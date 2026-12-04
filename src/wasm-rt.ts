import { execFileSync } from "node:child_process";
import { createHash, randomFillSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CheckedProgram } from "./checker.ts";
import { buildIr } from "./ir.ts";
import { emitLlvm, type EmitLlvmOptions } from "./llvm-emit.ts";
import { detectLlvmToolchain } from "./native-build.ts";
import { defaultWasmTarget } from "./target.ts";
import type { ExecutionMode } from "./wasm-emit.ts";

const RUNTIME_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "runtime");
const PRECOMPILED_RT_WASM_PATH = join(RUNTIME_DIR, "verin_rt.wasm");

const VERIN_NULL = 0xfff8000000000000n;
const VERIN_FALSE = 0xfff9000000000000n;
const VERIN_TRUE = 0xfff9000000000001n;
const VERIN_TAG_MASK = 0xffff000000000000n;
const VERIN_TAG_STR = 0xfffa000000000000n;
const VERIN_TAG_LIST = 0xfffb000000000000n;
const VERIN_TAG_REC = 0xfffc000000000000n;
const VERIN_TAG_STRUCT = 0xfffd000000000000n;
const VERIN_TAG_TBUF = 0xfffe000000000000n;

let cachedRtModule: WebAssembly.Module | null = null;
const f64Scratch = new Float64Array(1);
const u32Scratch = new Uint32Array(f64Scratch.buffer);
const u64Scratch = new BigUint64Array(f64Scratch.buffer);
const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();

export interface BuildWasmRtOptions extends EmitLlvmOptions {
  /** Optimization level (`"O3"` default). */
  optLevel?: "O0" | "O1" | "O2" | "O3";
  /** Optional output path to write the compiled user `.wasm` file. */
  outPath?: string;
}

export interface WasmRtBufferMeta {
  name: string;
  kind: "typed_array" | "soa";
  elemType?: string;
  ptrExport?: string;
  lenExport: string;
  structName?: string;
  fields?: Array<{ name: string; elemType: string; ptrExport: string }>;
}

export interface WasmRtModuleMeta {
  states: Array<{ id: number; name: string }>;
  events: Array<{ id: number; name: string; arities?: number[] }>;
  views: Array<{
    id: number;
    name: string;
    exportName: string;
    paramKinds: Array<"f64" | "bool" | "val">;
    minArity?: number;
    retKind: "f64" | "bool" | "val";
  }>;
  exportedFns?: Array<{
    name: string;
    exportName: string;
    paramKinds: Array<"f64" | "bool" | "val">;
    minArity?: number;
    retKind: "f64" | "bool" | "val";
  }>;
  buffers?: WasmRtBufferMeta[];
  inputs: Array<{ name: string; setterName: string }>;
  rootFields?: Array<{ name: string; offset: number; irType: "f64" | "val" }>;
  capabilities?: string[];
  mode: ExecutionMode;
  fuelMetering?: string;
  version?: string;
}

const ZERO_COPY_ELEM_TYPES = new Set([
  "u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64", "bool",
]);

/** Collect all module-level `var` typed arrays & `soa Struct[]` eligible for zero-copy host bindings (#44). */
export function collectExposedBuffers(checked: CheckedProgram): WasmRtBufferMeta[] {
  const structByName = new Map((checked.program.structs ?? []).map((s) => [s.name, s]));
  const out: WasmRtBufferMeta[] = [];
  for (const v of checked.program.vars) {
    if (v.name.startsWith("__")) continue;
    const sym = sanitizeSym(v.name);
    let soaStructName: string | undefined;
    let elemType: string | undefined;
    if (v.init.kind === "typed_array") {
      if (v.init.soa && structByName.has(v.init.elemType)) {
        soaStructName = v.init.elemType;
      } else if (!v.init.soa && ZERO_COPY_ELEM_TYPES.has(v.init.elemType)) {
        elemType = v.init.elemType;
      }
    } else if (v.typeName) {
      const t = v.typeName.trim();
      if (t.startsWith("soa ")) {
        const sn = t.slice(4).replace(/\[\]$/, "").trim();
        if (structByName.has(sn)) soaStructName = sn;
      } else if (t === "bytes") {
        elemType = "u8";
      } else if (t.endsWith("[]")) {
        const el = t.slice(0, -2).trim();
        if (ZERO_COPY_ELEM_TYPES.has(el)) elemType = el;
      }
    }
    if (soaStructName) {
      const st = structByName.get(soaStructName)!;
      const fields = st.fields
        .map((f) => ({
          name: f.name,
          elemType: f.typeName.replace(/\?$/, "").trim(),
          ptrExport: `verin_buf_ptr_${sym}_${sanitizeSym(f.name)}`,
        }))
        .filter((f) => ZERO_COPY_ELEM_TYPES.has(f.elemType));
      if (fields.length === st.fields.length && fields.length > 0) {
        out.push({
          name: v.name,
          kind: "soa",
          structName: soaStructName,
          lenExport: `verin_buf_len_${sym}`,
          fields,
        });
      }
    } else if (elemType) {
      out.push({
        name: v.name,
        kind: "typed_array",
        elemType,
        ptrExport: `verin_buf_ptr_${sym}`,
        lenExport: `verin_buf_len_${sym}`,
      });
    }
  }
  return out;
}

/** Collect expected parameter arities per non-wildcard event name across all states and accepts decls. */
export function collectEventArities(checked: CheckedProgram): Map<string, number[]> {
  const byName = new Map<string, Set<number>>();
  const add = (ev: string, n: number) => {
    if (ev === "*" || ev.endsWith(".*") || ev.startsWith("__timer_")) return;
    let s = byName.get(ev);
    if (!s) {
      s = new Set<number>();
      byName.set(ev, s);
    }
    s.add(n);
  };
  for (const acc of checked.program.accepts ?? []) {
    add(acc.name, acc.params.length);
  }
  for (const st of checked.states ?? []) {
    for (const h of st.onHandlers ?? []) {
      add(h.event, h.params.length);
    }
  }
  const out = new Map<string, number[]>();
  for (const [k, s] of byName) out.set(k, Array.from(s).sort((a, b) => a - b));
  return out;
}

export function readWasmRtMeta(wasmBytes: Uint8Array): WasmRtModuleMeta | null {
  try {
    const mod = new WebAssembly.Module(wasmBytes as unknown as BufferSource);
    const secs = [
      ...WebAssembly.Module.customSections(mod, "verin.wasmrt"),
      ...WebAssembly.Module.customSections(mod, "statescript.wasmrt"),
    ];
    if (secs.length === 0) return null;
    return JSON.parse(utf8Dec.decode(new Uint8Array(secs[0]))) as WasmRtModuleMeta;
  } catch {
    return null;
  }
}

export interface WasmRtBuildResult {
  wasm: Uint8Array;
  meta: WasmRtModuleMeta;
  llBytes: number;
}

function sanitizeSym(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

const SCALAR_NUM_TYPES = new Set([
  "int", "float", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64",
]);

export function getPrecompiledRuntimeWasmPath(): string {
  return PRECOMPILED_RT_WASM_PATH;
}

export function getPrecompiledRuntimeWasmModule(): WebAssembly.Module {
  if (cachedRtModule) return cachedRtModule;
  if (!existsSync(PRECOMPILED_RT_WASM_PATH)) {
    throw new Error(`Precompiled WASM runtime not found at ${PRECOMPILED_RT_WASM_PATH}`);
  }
  cachedRtModule = new WebAssembly.Module(readFileSync(PRECOMPILED_RT_WASM_PATH));
  return cachedRtModule;
}

/**
 * Compiles a checked Verin program into a tiny user `.wasm` module (~4-12 KB)
 * that imports `memory` and all `verin_*` runtime functions directly from the precompiled
 * `runtime/verin_rt.wasm` (WASM-to-WASM direct calls, zero JS crossings inside loops!).
 */
export function buildWasmRtModule(
  checked: CheckedProgram,
  options: BuildWasmRtOptions = {},
): WasmRtBuildResult {
  const tc = detectLlvmToolchain();
  if (!tc.available || !tc.clangPath) {
    throw new Error(`LLVM/clang toolchain not found on PATH.\nInstall it with:\n  ${tc.installHint}`);
  }

  const mode: ExecutionMode = options.mode ?? "fast";
  const ll = emitLlvm(checked, {
    ...options,
    mode,
    target: options.target ?? defaultWasmTarget(true),
    targetTriple: "wasm32-unknown-unknown",
  });
  const ir = buildIr(checked, { mode, fuelMetering: options.fuelMetering, isWasm32: true });
  const enumNames = new Set([
    ...(checked.program.enums ?? []).map((e) => e.name),
    ...(checked.program.bitsets ?? []).map((b) => b.name),
  ]);

  const paramKind = (t?: string): "f64" | "bool" | "val" => {
    if (!t) return "val";
    const c = t.trim();
    if (SCALAR_NUM_TYPES.has(c) || enumNames.has(c)) return "f64";
    if (c === "bool") return "bool";
    return "val";
  };

  const evArities = collectEventArities(checked);
  const meta: WasmRtModuleMeta = {
    states: ir.states.map((s) => ({ id: s.id, name: s.name })),
    events: ir.events.map((e) => {
      const arities = evArities.get(e.name);
      return arities ? { id: e.id, name: e.name, arities } : { id: e.id, name: e.name };
    }),
    views: (checked.program.views ?? []).map((vw, id) => ({
      id,
      name: vw.name,
      exportName: `verin_view_${sanitizeSym(vw.name)}`,
      paramKinds: vw.params.map((p) => paramKind(p.typeName)),
      minArity: vw.params.filter((p) => p.defaultExpr === undefined).length,
      retKind: paramKind(vw.typeName),
    })),
    exportedFns: checked.program.fns
      .filter((fn) => fn.isExported && !fn.typeParams?.length && !fn.methodOf)
      .map((fn) => ({
        name: fn.name,
        exportName: `verin_export_${sanitizeSym(fn.name)}`,
        paramKinds: fn.params.map((p) => paramKind(p.typeName)),
        minArity: fn.params.filter((p) => p.defaultExpr === undefined).length,
        retKind: paramKind(fn.returnType),
      })),
    buffers: collectExposedBuffers(checked),
    inputs: ir.fields
      .filter((f) => f.scope === "input")
      .map((f) => ({ name: f.name, setterName: `verin_machine_set_input_${sanitizeSym(f.name)}` })),
    mode,
  };

  const workDir = mkdtempSync(join(tmpdir(), "verin-wasmrt-"));
  try {
    const llPath = join(workDir, "module.ll");
    const objPath = join(workDir, "module.o");
    const wasmPath = join(workDir, "module.wasm");
    writeFileSync(llPath, ll, "utf8");

    const opt = `-${options.optLevel ?? "O3"}`;
    execFileSync(
      tc.clangPath,
      [
        "--target=wasm32-unknown-unknown",
        opt,
        "-msimd128",
        "-mbulk-memory",
        ...(mode === "raw" ? ["-fno-math-errno"] : []),
        "-Wno-override-module",
        "-c",
        llPath,
        "-o",
        objPath,
      ],
      { stdio: "pipe" },
    );

    // Place user module .data + 64KB stack starting at 131072 (above verin_rt.wasm's [0..90KB]).
    // Dynamic malloc starts at max(262144, module.__heap_base) via verin_wasm_init_heap().
    execFileSync(
      "wasm-ld",
      [
        "--no-entry",
        "--export-all",
        "--import-memory",
        "--allow-undefined",
        "--global-base=131072",
        "-z",
        "stack-size=65536",
        objPath,
        "-o",
        wasmPath,
      ],
      { stdio: "pipe" },
    );

    const wasm = new Uint8Array(readFileSync(wasmPath));
    if (options.outPath) writeFileSync(options.outPath, wasm);
    return { wasm, meta, llBytes: Buffer.byteLength(ll, "utf8") };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export interface WasmRtMachine {
  readonly meta: WasmRtModuleMeta;
  readonly memory: WebAssembly.Memory;
  readonly machinePtr: number;
  readonly exports: Record<string, any>;
  readonly rawExports: Record<string, any>;
  readonly rtExports: Record<string, any>;
  readonly eventIds: Record<string, number>;
  readonly manifest?: Record<string, any>;
  readonly snapshot: Record<string, any>;
  readonly initialResult?: Record<string, any>;
  readonly events: Record<string, (...args: unknown[]) => any>;
  step(event: string | { name: string; args?: unknown[] }, args?: unknown[]): any;
  stepFast(eventName: string, args?: unknown[]): { ok: boolean; state: string; done: boolean; emits: Array<{ port: string; args: unknown[] }>; refused?: { reason: string } };
  stepRaw(eventId: number, a0?: unknown, a1?: unknown, a2?: unknown): boolean;
  view(name: string, ...args: unknown[]): unknown;
  rawView(name: string): (...args: unknown[]) => unknown;
  views(): Record<string, unknown>;
  getSnapshot(): Record<string, any>;
  stateId(): number;
  stateName(): string;
  isDone(): boolean;
  close(): void;
  [directMethod: string]: any;
}

export interface WasmRtHostOptions {
  mode?: ExecutionMode;
  fuelLimit?: number;
  allow?: string[];
  checkInvariants?: boolean;
  recordJournal?: boolean;
  lazySnapshots?: boolean;
  invariantErrorCtor?: new (idx: number, state: string) => Error;
  restoredSnapshot?: Record<string, any>;
}

export function createWasmRtMachine(
  built: WasmRtBuildResult | Uint8Array,
  metaOrInputs?: WasmRtModuleMeta | Record<string, unknown>,
  maybeInputs?: Record<string, unknown>,
  options: WasmRtHostOptions = {},
): WasmRtMachine {
  const wasmBytes = built instanceof Uint8Array ? built : built.wasm;
  let meta: WasmRtModuleMeta;
  let inputs: Record<string, unknown>;
  if (built instanceof Uint8Array) {
    if (metaOrInputs && "states" in metaOrInputs && Array.isArray((metaOrInputs as any).states)) {
      meta = metaOrInputs as WasmRtModuleMeta;
      inputs = maybeInputs ?? {};
    } else {
      const embedded = readWasmRtMeta(wasmBytes);
      if (!embedded) throw new Error("WASM module is missing custom section 'verin.wasmrt'");
      meta = embedded;
      inputs = (metaOrInputs as Record<string, unknown>) ?? {};
    }
  } else {
    meta = built.meta;
    inputs = (metaOrInputs as Record<string, unknown>) ?? {};
  }

  // Enforce default-deny policy for `unsafe.wasm`
  if (meta.capabilities?.includes("unsafe.wasm") && !options.allow?.includes("unsafe.wasm")) {
    throw new Error(
      "Capability policy denied: module requires 'unsafe.wasm' (pass allow: ['unsafe.wasm'] to grant explicitly)",
    );
  }

  const rtMod = getPrecompiledRuntimeWasmModule();
  const reCache = new Map<string, RegExp>();
  const portCache = new Map<number, string>();
  const staticStrCache = new Map<number, string>();
  let memRef: WebAssembly.Memory | null = null;
  let u8Ref: Uint8Array | null = null;
  let u32Ref: Uint32Array | null = null;
  let i32Ref: Int32Array | null = null;
  let f64Ref: Float64Array | null = null;
  let dvRef: DataView | null = null;
  let nodeBufRef: Buffer | null = null;
  const syncMemViews = () => {
    const buf = memRef!.buffer;
    if (!u8Ref || u8Ref.buffer !== buf) {
      u8Ref = new Uint8Array(buf);
      u32Ref = new Uint32Array(buf);
      i32Ref = new Int32Array(buf);
      f64Ref = new Float64Array(buf);
      dvRef = new DataView(buf);
      nodeBufRef = typeof Buffer !== "undefined" ? Buffer.from(buf) : null;
    }
  };
  const getU8 = (): Uint8Array => {
    syncMemViews();
    return u8Ref!;
  };
  const getDV = (): DataView => {
    syncMemViews();
    return dvRef!;
  };

  const rtInst = new WebAssembly.Instance(rtMod, {
    env: {
      verin_host_pow: (x: number, y: number) => Math.pow(x, y),
      verin_host_fmt_f64: (x: number, ptr: number, cap: number): number => {
        const s = Number.isFinite(x) ? Number(x.toPrecision(15)).toString() : String(x);
        const bytes = utf8Enc.encode(s);
        const n = Math.min(bytes.length, Math.max(0, cap - 1));
        const u8 = getU8();
        u8.set(bytes.subarray(0, n), ptr);
        u8[ptr + n] = 0;
        return n;
      },
      verin_host_regex_test: (sptr: number, slen: number, pptr: number, plen: number): number => {
        const u8 = getU8();
        const pat = utf8Dec.decode(u8.subarray(pptr, pptr + plen));
        let re = reCache.get(pat);
        if (!re) {
          try {
            re = new RegExp(pat);
          } catch {
            return 0;
          }
          if (reCache.size > 64) reCache.clear();
          reCache.set(pat, re);
        }
        const str = utf8Dec.decode(u8.subarray(sptr, sptr + slen));
        return re.test(str) ? 1 : 0;
      },
      verin_host_now_ms: () => Date.now(),
      verin_host_random_bytes: (ptr: number, len: number) => {
        randomFillSync(getU8(), ptr, len);
      },
    },
  });

  const rtExp = rtInst.exports as Record<string, any>;
  memRef = rtExp.memory as WebAssembly.Memory;

  const userMod = new WebAssembly.Module(wasmBytes);
  const userInst = new WebAssembly.Instance(userMod, { env: rtExp });
  const modExp = userInst.exports as Record<string, any>;

  const modHeapBase =
    typeof modExp.__heap_base === "object" && modExp.__heap_base !== null
      ? Number(modExp.__heap_base.value)
      : 262144;
  rtExp.verin_wasm_init_heap(modHeapBase);

  const mode = options.mode ?? meta.mode ?? "fast";
  const fuelLimit = options.fuelLimit ?? 50_000_000;
  const checkInvariants = options.checkInvariants ?? (mode === "safe");
  const recordJournal = options.recordJournal ?? (mode === "safe");
  // Pass fast_mode=1 so WASM doesn't unreachable-trap on invariants; JS invokes verin_machine_check_invariants and throws InvariantViolationError cleanly!
  const mPtr: number = modExp.verin_machine_new(fuelLimit, 1);

  // Scratch arg array (8 x u64 = 64 bytes) & 128 KB bump scratch buffer in WASM memory
  const argBufPtr: number = rtExp.verin_wasm_alloc_bytes(64);
  let strBufPtr: number = rtExp.verin_wasm_alloc_bytes(131072);
  let strBufCap = 131072;
  let strCursor = 0;

  const allocScratch = (bytes: number): number => {
    const aligned = (bytes + 7) & ~7;
    if (strCursor + aligned > strBufCap) {
      if (strCursor === 0) {
        rtExp.verin_wasm_free_bytes(strBufPtr);
        strBufCap = Math.max(aligned, strBufCap * 2);
        strBufPtr = rtExp.verin_wasm_alloc_bytes(strBufCap);
      } else {
        return -1;
      }
    }
    const ptr = strBufPtr + strCursor;
    strCursor += aligned;
    return ptr;
  };

  const fnv1aBytes = (u8: Uint8Array, ptr: number, len: number): number => {
    let h = 0x811c9dc5;
    for (let i = 0; i < len; i++) {
      h ^= u8[ptr + i];
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  };

  // Zero-WASM-call string writer into bump scratch buffer (returns aligned VerinStr* ptr or -1 if full).
  const writeStrToScratch = (val: string, computeHash: boolean): number => {
    syncMemViews();
    const n = val.length;
    const maxBytes = n * 3 + 1;
    const need = (24 + maxBytes + 7) & ~7;
    if (strCursor + need > strBufCap) {
      if (strCursor === 0) {
        rtExp.verin_wasm_free_bytes(strBufPtr);
        strBufCap = Math.max(need, strBufCap * 2);
        strBufPtr = rtExp.verin_wasm_alloc_bytes(strBufCap);
        syncMemViews();
      } else {
        return -1;
      }
    }
    const base = strBufPtr + strCursor;
    const dataPtr = base + 24;
    const u8 = u8Ref!;
    let byteLen = n;
    let ascii = true;
    if (n <= 256) {
      for (let i = 0; i < n; i++) {
        const c = val.charCodeAt(i);
        if (c > 127) { ascii = false; break; }
        u8[dataPtr + i] = c;
      }
      if (!ascii) {
        if (nodeBufRef) {
          byteLen = nodeBufRef.write(val, dataPtr, maxBytes, "utf8");
        } else {
          byteLen = utf8Enc.encodeInto(val, u8.subarray(dataPtr, dataPtr + maxBytes)).written ?? 0;
        }
      }
    } else if (nodeBufRef) {
      byteLen = nodeBufRef.write(val, dataPtr, maxBytes, "utf8");
      ascii = byteLen === n;
    } else {
      byteLen = utf8Enc.encodeInto(val, u8.subarray(dataPtr, dataPtr + maxBytes)).written ?? 0;
      ascii = byteLen === n;
    }
    u8[dataPtr + byteLen] = 0;
    const u32 = u32Ref!;
    const bi = base >>> 2;
    u32[bi + 0] = 1;                                                      // rc = 1
    u32[bi + 1] = byteLen;                                                // len
    u32[bi + 2] = ascii ? 3 : 2;                                          // VERIN_STR_ARENA | (ascii ? VERIN_STR_ASCII : 0)
    u32[bi + 3] = computeHash ? fnv1aBytes(u8, dataPtr, byteLen) : 0;     // hash
    u32[bi + 4] = dataPtr;                                                // ptr
    strCursor = (base - strBufPtr) + ((24 + byteLen + 1 + 7) & ~7);
    return base;
  };

  // Zero-WASM-call, zero-BigInt, zero-JSON VerinVal writer directly to 8-byte aligned linear memory offset `off`.
  const writeValAt = (val: unknown, off: number): void => {
    syncMemViews();
    const u32 = u32Ref!;
    const oi = off >>> 2;
    if (typeof val === "number") {
      if ((off & 7) === 0) f64Ref![off >>> 3] = val;
      else dvRef!.setFloat64(off, val, true);
      return;
    }
    if (val === null || val === undefined) {
      u32[oi] = 0;
      u32[oi + 1] = 0xfff80000;
      return;
    }
    if (typeof val === "boolean") {
      u32[oi] = val ? 1 : 0;
      u32[oi + 1] = 0xfff90000;
      return;
    }
    if (typeof val === "string") {
      const sPtr = writeStrToScratch(val, false);
      if (sPtr >= 0) {
        const u32b = u32Ref!;
        u32b[oi] = sPtr;
        u32b[oi + 1] = 0xfffa0000;
        return;
      }
      const bv = boxViewValFallback(val);
      getDV().setBigUint64(off, bv, true);
      return;
    }
    if (val instanceof Uint8Array) {
      const len = val.length;
      const savedCursor = strCursor;
      const hdr = allocScratch(24);
      const dataPtr = hdr >= 0 ? (len > 0 ? allocScratch(len) : 0) : -1;
      if (hdr >= 0 && (len === 0 || dataPtr >= 0)) {
        syncMemViews();
        const u32b = u32Ref!;
        const u8b = u8Ref!;
        if (len > 0) u8b.set(val, dataPtr);
        const hi = hdr >>> 2;
        u32b[hi + 0] = 2;       // rc = 2 (immutable scratch view; CoW on mutation)
        u32b[hi + 1] = len;     // len
        u32b[hi + 2] = len;     // cap
        u32b[hi + 3] = 2;       // flags = VERIN_STR_ARENA
        u32b[hi + 4] = 0x0100;  // elem_kind = 0 (u8), elem_size = 1, _pad = 0 (little-endian)
        u32b[hi + 5] = dataPtr; // data
        u32b[oi] = hdr;
        u32b[oi + 1] = 0xfffe0000;
        return;
      }
      strCursor = savedCursor;
    } else if (Array.isArray(val)) {
      const len = val.length;
      const savedCursor = strCursor;
      const hdr = allocScratch(24);
      const itemsPtr = hdr >= 0 ? (len > 0 ? allocScratch(len * 8) : 0) : -1;
      if (hdr >= 0 && (len === 0 || itemsPtr >= 0)) {
        syncMemViews();
        const u32b = u32Ref!;
        const f64b = f64Ref!;
        const hi = hdr >>> 2;
        u32b[hi + 0] = 2;        // rc = 2 (immutable view in scratch; CoW on mutation)
        u32b[hi + 1] = len;      // len
        u32b[hi + 2] = len;      // cap
        u32b[hi + 3] = 2;        // flags = VERIN_STR_ARENA
        u32b[hi + 4] = itemsPtr; // items
        const aligned8 = (itemsPtr & 7) === 0;
        const baseF64 = itemsPtr >>> 3;
        const dvB = dvRef!;
        for (let i = 0; i < len; i++) {
          const el = val[i];
          if (typeof el === "number") {
            if (aligned8) f64b[baseF64 + i] = el;
            else dvB.setFloat64(itemsPtr + i * 8, el, true);
          } else {
            writeValAt(el, itemsPtr + i * 8);
          }
        }
        syncMemViews();
        u32Ref![oi] = hdr;
        u32Ref![oi + 1] = 0xfffb0000;
        return;
      }
      strCursor = savedCursor;
    } else if (typeof val === "object" && !(val instanceof Uint8Array)) {
      const obj = val as Record<string, unknown>;
      const keys = Object.keys(obj);
      const len = keys.length;
      if (len <= 7) {
        const savedCursor = strCursor;
        const hdr = allocScratch(24);
        const entriesPtr = hdr >= 0 ? (len > 0 ? allocScratch(len * 24) : 0) : -1;
        if (hdr >= 0 && (len === 0 || entriesPtr >= 0)) {
          let ok = true;
          for (let i = 0; i < len; i++) {
            const k = keys[i];
            const kPtr = writeStrToScratch(k, true);
            if (kPtr < 0) { ok = false; break; }
            const ep = entriesPtr + i * 24;
            const u32b = u32Ref!;
            const ei = ep >>> 2;
            u32b[ei + 0] = kPtr;                  // key
            u32b[ei + 4] = u32b[(kPtr >>> 2) + 3];// hash
            u8Ref![ep + 20] = 1;                  // state = occupied
            writeValAt(obj[k], ep + 8);
          }
          if (ok) {
            syncMemViews();
            const u32c = u32Ref!;
            const hi = hdr >>> 2;
            u32c[hi + 0] = 2;          // rc = 2
            u32c[hi + 1] = len;        // len
            u32c[hi + 2] = len;        // used
            u32c[hi + 3] = len;        // cap
            u32c[hi + 4] = 2 | 8;      // VERIN_STR_ARENA | VERIN_REC_FLAT
            u32c[hi + 5] = entriesPtr; // entries
            u32c[oi] = hdr;
            u32c[oi + 1] = 0xfffc0000;
            return;
          }
        }
        strCursor = savedCursor;
      }
    }
    const bv = boxViewValFallback(val);
    getDV().setBigUint64(off, bv, true);
  };

  const boxF64 = (d: number): bigint => {
    f64Scratch[0] = d;
    return u64Scratch[0];
  };

  const unboxF64 = (v: bigint): number => {
    u64Scratch[0] = v;
    return f64Scratch[0];
  };

  const boxViewValFallback = (val: unknown): bigint => {
    if (typeof val === "string") {
      const enc = utf8Enc.encode(val);
      const p: number = rtExp.verin_wasm_alloc_bytes(enc.length + 1);
      getU8().set(enc, p);
      getU8()[p + enc.length] = 0;
      const sv = rtExp.verin_wasm_make_str(mPtr, p, enc.length) as bigint;
      rtExp.verin_wasm_free_bytes(p);
      return sv;
    }
    if (val instanceof Uint8Array) {
      const tb = rtExp.verin_tbuf_new(mPtr, 0, val.length, val.length > 8 ? val.length : 8, 0, VERIN_NULL) as bigint;
      const ptr: number = rtExp.verin_wasm_tbuf_ptr(tb);
      getU8().set(val, ptr);
      return tb;
    }
    const json = JSON.stringify(val);
    const enc = utf8Enc.encode(json);
    const base = allocScratch(24 + enc.length + 1);
    const dataPtr = base >= 0 ? base + 24 : rtExp.verin_wasm_alloc_bytes(enc.length + 1);
    getU8().set(enc, dataPtr);
    getU8()[dataPtr + enc.length] = 0;
    const jsStr = rtExp.verin_str_lit(mPtr, dataPtr, enc.length) as bigint;
    const dec = rtExp.verin_json_decode(mPtr, jsStr) as bigint;
    if (base < 0) rtExp.verin_wasm_free_bytes(dataPtr);
    return dec;
  };

  // Fast VerinVal boxer returning bigint (for direct verin_view_* calls with i64 params).
  const boxViewVal = (val: unknown): bigint => {
    if (val === null || val === undefined) return VERIN_NULL;
    if (typeof val === "boolean") return val ? VERIN_TRUE : VERIN_FALSE;
    if (typeof val === "number") return boxF64(val);
    if (typeof val === "string") {
      const sPtr = writeStrToScratch(val, false);
      if (sPtr >= 0) {
        u32Scratch[0] = sPtr;
        u32Scratch[1] = 0xfffa0000;
        return u64Scratch[0];
      }
      return boxViewValFallback(val);
    }
    if (val instanceof Uint8Array || Array.isArray(val) || typeof val === "object") {
      writeValAt(val, argBufPtr);
      return getDV().getBigUint64(argBufPtr, true);
    }
    return boxViewValFallback(val);
  };

  // Durable-safe boxer for inputs & snapshot restoration.
  const boxStepVal = (val: unknown): bigint => {
    if (
      val === null ||
      val === undefined ||
      typeof val === "boolean" ||
      typeof val === "number" ||
      typeof val === "string"
    ) {
      return boxViewVal(val);
    }
    const v = boxViewVal(val);
    if ((v & VERIN_TAG_MASK) >= VERIN_TAG_STR) {
      return rtExp.verin_promote(mPtr, v) as bigint;
    }
    return v;
  };

  const readVerinStrAt = (sPtr: number): string => {
    const u32 = u32Ref!;
    const si = sPtr >>> 2;
    const flags = u32[si + 2];
    if ((flags & 4) !== 0) {
      // VERIN_STR_STATIC (.rodata immutable string): cache by pointer!
      const cached = staticStrCache.get(sPtr);
      if (cached !== undefined) return cached;
      const len = u32[si + 1];
      if (len === 0) { staticStrCache.set(sPtr, ""); return ""; }
      const dataPtr = u32[si + 4];
      let s: string;
      if (nodeBufRef) {
        s = nodeBufRef.toString((flags & 1) !== 0 ? "latin1" : "utf8", dataPtr, dataPtr + len);
      } else {
        const u8 = u8Ref!;
        s = utf8Dec.decode(u8.subarray(dataPtr, dataPtr + len));
      }
      staticStrCache.set(sPtr, s);
      return s;
    }
    const len = u32[si + 1];
    if (len === 0) return "";
    const dataPtr = u32[si + 4];
    if (nodeBufRef) {
      return (flags & 1) !== 0
        ? nodeBufRef.toString("latin1", dataPtr, dataPtr + len)
        : nodeBufRef.toString("utf8", dataPtr, dataPtr + len);
    }
    const u8 = u8Ref!;
    return utf8Dec.decode(u8.subarray(dataPtr, dataPtr + len));
  };

  const readStaticPort = (pPtr: number, pLen: number): string => {
    let cached = portCache.get(pPtr);
    if (cached !== undefined) return cached;
    syncMemViews();
    const u8 = u8Ref!;
    let s = "";
    if (pLen <= 64) {
      for (let i = 0; i < pLen; i++) s += String.fromCharCode(u8[pPtr + i]);
    } else {
      s = nodeBufRef
        ? nodeBufRef.toString("latin1", pPtr, pPtr + pLen)
        : utf8Dec.decode(u8.subarray(pPtr, pPtr + pLen));
    }
    portCache.set(pPtr, s);
    return s;
  };

  // Zero-BigInt, zero-JSON pointer unboxer using direct Uint32/Int32/Float64Array views.
  const unboxPtr = (hiTag: number, ptr: number): unknown => {
    syncMemViews();
    const u32 = u32Ref!;
    const i32 = i32Ref!;
    const u8 = u8Ref!;
    const pi = ptr >>> 2;
    if (hiTag === 0xfffa) {
      return readVerinStrAt(ptr);
    }
    if (hiTag === 0xfffe) {
      const len = u32[pi + 1];
      const flags = u32[pi + 3];
      const elemKind = u8[ptr + 16];
      const dataPtr = u32[pi + 5];
      if ((flags & 128) !== 0) {
        const jv = rtExp.verin_json_encode(mPtr, VERIN_TAG_TBUF | BigInt(ptr)) as bigint;
        return JSON.parse(readVerinStrAt(Number(jv & 0xffffffffn)));
      }
      if (elemKind === 0) return u8.slice(dataPtr, dataPtr + len);
      const out = new Array<unknown>(len);
      if (elemKind === 5) {
        const di = dataPtr >>> 2;
        for (let i = 0; i < len; i++) out[i] = i32[di + i];
        return out;
      }
      if (elemKind === 4) {
        const di = dataPtr >>> 2;
        for (let i = 0; i < len; i++) out[i] = u32[di + i];
        return out;
      }
      if (elemKind === 9) {
        if ((dataPtr & 7) === 0) {
          const df = dataPtr >>> 3;
          const f64 = f64Ref!;
          for (let i = 0; i < len; i++) out[i] = f64[df + i];
        } else {
          const dv = dvRef!;
          for (let i = 0; i < len; i++) out[i] = dv.getFloat64(dataPtr + i * 8, true);
        }
        return out;
      }
      const dv = dvRef!;
      switch (elemKind) {
        case 1: for (let i = 0; i < len; i++) out[i] = dv.getInt8(dataPtr + i); break;
        case 2: for (let i = 0; i < len; i++) out[i] = dv.getUint16(dataPtr + i * 2, true); break;
        case 3: for (let i = 0; i < len; i++) out[i] = dv.getInt16(dataPtr + i * 2, true); break;
        case 6: for (let i = 0; i < len; i++) out[i] = Number(dv.getBigUint64(dataPtr + i * 8, true)); break;
        case 7: for (let i = 0; i < len; i++) out[i] = Number(dv.getBigInt64(dataPtr + i * 8, true)); break;
        case 8: for (let i = 0; i < len; i++) out[i] = dv.getFloat32(dataPtr + i * 4, true); break;
        case 10: for (let i = 0; i < len; i++) out[i] = u8[dataPtr + i] !== 0; break;
        case 11: for (let i = 0; i < len; i++) out[i] = unboxAt(dataPtr + i * 8); break;
      }
      return out;
    }
    if (hiTag === 0xfffb) {
      const len = u32[pi + 1];
      const itemsPtr = u32[pi + 4];
      const out = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        out[i] = unboxAt(itemsPtr + i * 8);
      }
      return out;
    }
    if (hiTag === 0xfffc) {
      const len = u32[pi + 1];
      const cap = u32[pi + 3];
      const flags = u32[pi + 4];
      const out: Record<string, unknown> = {};
      if ((flags & (256 | 512)) !== 0) {
        let ni = i32[pi + 7]; // head at +28
        const nodesPtr = u32[pi + 12]; // nodes at +48
        while (ni >= 0) {
          const np = nodesPtr + ni * 32;
          const kPtr = u32[np >>> 2];
          out[readVerinStrAt(kPtr)] = unboxAt(np + 8);
          ni = i32[(np + 24) >>> 2];
        }
        return out;
      }
      const entriesPtr = u32[pi + 5];
      if ((flags & 8) !== 0) {
        for (let i = 0; i < len; i++) {
          const ep = entriesPtr + i * 24;
          out[readVerinStrAt(u32[ep >>> 2])] = unboxAt(ep + 8);
        }
      } else {
        for (let i = 0; i < cap; i++) {
          const ep = entriesPtr + i * 24;
          if (u8[ep + 20] === 1) {
            out[readVerinStrAt(u32[ep >>> 2])] = unboxAt(ep + 8);
          }
        }
      }
      return out;
    }
    if (hiTag === 0xfffd) {
      const descPtr = u32[pi + 2];
      const dIdx = descPtr >>> 2;
      const nfields = u32[dIdx + 2];
      const namesPtr = u32[dIdx + 3];
      const ni = namesPtr >>> 2;
      const out: Record<string, unknown> = {};
      for (let i = 0; i < nfields; i++) {
        out[readVerinStrAt(u32[ni + i])] = unboxAt(ptr + 16 + i * 8);
      }
      return out;
    }
    return null;
  };

  // Zero-BigInt VerinVal reader directly from linear memory offset `off`.
  const unboxAt = (off: number): unknown => {
    const u32 = u32Ref!;
    const oi = off >>> 2;
    const hi = u32[oi + 1];
    const hiTag = hi >>> 16;
    if (hiTag < 0xfff8) {
      return (off & 7) === 0 ? f64Ref![off >>> 3] : dvRef!.getFloat64(off, true);
    }
    if (hiTag === 0xfff8) return null;
    if (hiTag === 0xfff9) return u32[oi] !== 0;
    return unboxPtr(hiTag, u32[oi]);
  };

  // Zero-BigInt-allocation unboxer via shared ArrayBuffer scratch!
  const unboxVal = (raw: bigint): unknown => {
    u64Scratch[0] = raw;
    const hiTag = u32Scratch[1] >>> 16;
    if (hiTag < 0xfff8) return f64Scratch[0];
    if (hiTag === 0xfff8) return null;
    if (hiTag === 0xfff9) return u32Scratch[0] !== 0;
    syncMemViews();
    return unboxPtr(hiTag, u32Scratch[0]);
  };

  // Set inputs
  for (const inp of meta.inputs) {
    if (inp.name in inputs && typeof modExp[inp.setterName] === "function") {
      strCursor = 0;
      modExp[inp.setterName](mPtr, boxStepVal(inputs[inp.name]));
    }
  }
  modExp.verin_machine_start(mPtr);

  const eventIds: Record<string, number> = {};
  const eventAritiesByName = new Map<string, number[]>();
  for (const e of meta.events) {
    eventIds[e.name] = e.id;
    if (e.arities && e.arities.length > 0) eventAritiesByName.set(e.name, e.arities);
  }
  const stateNames = new Map<number, string>(meta.states.map((s) => [s.id, s.name]));
  const stateIdByName = new Map<string, number>(meta.states.map((s) => [s.name, s.id]));
  const viewByName = new Map(meta.views.map((v) => [v.name, v]));

  // Hydrate restored JSON snapshot if provided (enables initMachine/stepMachine/CLI --snapshot on i64 WASM!)
  const rs = options.restoredSnapshot;
  if (rs) {
    const dv = getDV();
    const sid = stateIdByName.get(String(rs.state));
    if (sid !== undefined) dv.setInt32(mPtr + 0, sid, true);
    getU8()[mPtr + 16] = rs.done ? 1 : 0;
    if (rs.output !== undefined) {
      strCursor = 0;
      dv.setBigUint64(mPtr + 24, boxStepVal(rs.output), true);
    }
    if (rs.rootVars && meta.rootFields) {
      for (const f of meta.rootFields) {
        if (!(f.name in rs.rootVars)) continue;
        const val = rs.rootVars[f.name];
        if (f.irType === "f64") {
          dv.setFloat64(mPtr + f.offset, Number(val), true);
        } else {
          strCursor = 0;
          const bv = boxStepVal(val);
          rtExp.verin_store_durable(mPtr, mPtr + f.offset, bv);
        }
      }
    }
  }

  // Zero-WASM-call arena reset for pure view() calls when defer_len === 0 && head->next === NULL.
  syncMemViews();
  const mIdx = mPtr >>> 2;
  const resetViewFast = (): void => {
    if (u8Ref!.buffer !== memRef!.buffer) syncMemViews();
    const u32 = u32Ref!;
    if (u32[mIdx + 22] === 0) {
      const hi = u32[mIdx + 16] >>> 2;
      if (u32[hi] === 0) {
        if (u32[hi + 2] !== 0) u32[hi + 2] = 0; // head->used = 0
        i32Ref![mIdx + 1] = fuelLimit; // fuel_remaining = fuel_limit
        return;
      }
    }
    rtExp.verin_rt_reset_step(mPtr);
    if (u8Ref!.buffer !== memRef!.buffer) syncMemViews();
  };
  const resetStepFast = resetViewFast;

  // Zero-BigInt direct arg writer into argBufPtr.
  const writeArgs = (args: unknown[], forStep: boolean): number => {
    const n = args.length < 8 ? args.length : 8;
    if (n === 0) return 0;
    strCursor = 0;
    for (let i = 0; i < n; i++) {
      const a = args[i];
      if (!forStep || a === null || a === undefined || typeof a === "number" || typeof a === "boolean" || typeof a === "string" || Array.isArray(a) || (typeof a === "object" && !(a instanceof Uint8Array))) {
        writeValAt(a, argBufPtr + i * 8);
      } else {
        const bv = boxStepVal(a);
        getDV().setBigUint64(argBufPtr + i * 8, bv, true);
      }
    }
    return n;
  };

  const stepFn = mode === "raw" && typeof modExp.verin_machine_step_raw === "function"
    ? modExp.verin_machine_step_raw
    : modExp.verin_machine_step_fast;

  const makeViewInvoker = (name: string): ((...args: unknown[]) => unknown) => {
    const vm = viewByName.get(name);
    if (!vm) throw new Error(`Unknown view '${name}'`);
    const directFn = modExp[vm.exportName];
    const pKinds = vm.paramKinds;
    const minArity = vm.minArity ?? pKinds.length;
    const maxArity = pKinds.length;
    const rKind = vm.retKind;

    const checkViewArgs = (argc: number, argsLike: IArguments | unknown[]): void => {
      if (argc < minArity || argc > maxArity) {
        const exp = minArity === maxArity ? `${maxArity}` : `${minArity}..${maxArity}`;
        throw new TypeError(`view("${name}") expects ${exp} arg(s), got ${argc}`);
      }
      for (let i = 0; i < argc; i++) {
        const k = pKinds[i];
        const a = argsLike[i];
        if (k === "f64" && a !== undefined && typeof a !== "number" && typeof a !== "bigint" && typeof a !== "boolean") {
          throw new TypeError(`view("${name}") arg ${i} expects a number, got ${typeof a}`);
        }
      }
    };

    const evalGeneric = (...args: unknown[]) => {
      checkViewArgs(args.length, args);
      resetStepFast();
      const n = writeArgs(args, false);
      const res = modExp.verin_machine_eval_view(mPtr, vm.id, n > 0 ? argBufPtr : 0, n) as bigint;
      return unboxVal(res);
    };

    // Fast path: direct typed `verin_view_<name>` with specialized monomorphic arg/return converters (0..6 args)
    if (typeof directFn === "function" && directFn.length === pKinds.length + 1) {
      const convArg = (k: "f64" | "bool" | "val", idx: number) =>
        k === "f64"
          ? (x: unknown) => {
              if (typeof x !== "number" && typeof x !== "bigint" && typeof x !== "boolean") {
                throw new TypeError(`view("${name}") arg ${idx} expects a number, got ${typeof x}`);
              }
              return Number(x);
            }
          : k === "bool"
            ? (x: unknown) => (x ? 1 : 0)
            : boxViewVal;
      const convOut: (r: any) => unknown =
        rKind === "f64"
          ? (r: any) => r
          : rKind === "bool"
            ? (r: any) => r !== 0
            : unboxVal;

      if (pKinds.length === 0) {
        return function () {
          if (arguments.length !== 0) {
            throw new TypeError(`view("${name}") expects 0 arg(s), got ${arguments.length}`);
          }
          resetViewFast();
          return convOut(directFn(mPtr));
        };
      }
      if (pKinds.length === 1) {
        const c0 = convArg(pKinds[0], 0);
        if (rKind === "f64") {
          return function (a0?: unknown) {
            if (arguments.length !== 1) return evalGeneric(...Array.from(arguments));
            resetViewFast();
            strCursor = 0;
            return directFn(mPtr, c0(a0));
          };
        }
        return function (a0?: unknown) {
          if (arguments.length !== 1) return evalGeneric(...Array.from(arguments));
          resetViewFast();
          strCursor = 0;
          return convOut(directFn(mPtr, c0(a0)));
        };
      }
      if (pKinds.length === 2) {
        const c0 = convArg(pKinds[0], 0);
        const c1 = convArg(pKinds[1], 1);
        return function (a0?: unknown, a1?: unknown) {
          if (arguments.length !== 2) return evalGeneric(...Array.from(arguments));
          resetViewFast();
          strCursor = 0;
          return convOut(directFn(mPtr, c0(a0), c1(a1)));
        };
      }
      if (pKinds.length === 3) {
        const c0 = convArg(pKinds[0], 0);
        const c1 = convArg(pKinds[1], 1);
        const c2 = convArg(pKinds[2], 2);
        return function (a0?: unknown, a1?: unknown, a2?: unknown) {
          if (arguments.length !== 3) return evalGeneric(...Array.from(arguments));
          resetViewFast();
          strCursor = 0;
          return convOut(directFn(mPtr, c0(a0), c1(a1), c2(a2)));
        };
      }
      if (pKinds.length === 4) {
        const c0 = convArg(pKinds[0], 0);
        const c1 = convArg(pKinds[1], 1);
        const c2 = convArg(pKinds[2], 2);
        const c3 = convArg(pKinds[3], 3);
        return function (a0?: unknown, a1?: unknown, a2?: unknown, a3?: unknown) {
          if (arguments.length !== 4) return evalGeneric(...Array.from(arguments));
          resetViewFast();
          strCursor = 0;
          return convOut(directFn(mPtr, c0(a0), c1(a1), c2(a2), c3(a3)));
        };
      }
      if (pKinds.length === 5) {
        const c0 = convArg(pKinds[0], 0);
        const c1 = convArg(pKinds[1], 1);
        const c2 = convArg(pKinds[2], 2);
        const c3 = convArg(pKinds[3], 3);
        const c4 = convArg(pKinds[4], 4);
        return function (a0?: unknown, a1?: unknown, a2?: unknown, a3?: unknown, a4?: unknown) {
          if (arguments.length !== 5) return evalGeneric(...Array.from(arguments));
          resetViewFast();
          strCursor = 0;
          return convOut(directFn(mPtr, c0(a0), c1(a1), c2(a2), c3(a3), c4(a4)));
        };
      }
      if (pKinds.length === 6) {
        const c0 = convArg(pKinds[0], 0);
        const c1 = convArg(pKinds[1], 1);
        const c2 = convArg(pKinds[2], 2);
        const c3 = convArg(pKinds[3], 3);
        const c4 = convArg(pKinds[4], 4);
        const c5 = convArg(pKinds[5], 5);
        return function (a0?: unknown, a1?: unknown, a2?: unknown, a3?: unknown, a4?: unknown, a5?: unknown) {
          if (arguments.length !== 6) return evalGeneric(...Array.from(arguments));
          resetViewFast();
          strCursor = 0;
          return convOut(directFn(mPtr, c0(a0), c1(a1), c2(a2), c3(a3), c4(a4), c5(a5)));
        };
      }
    }

    return evalGeneric;
  };

  const viewInvokers = new Map<string, (...args: unknown[]) => unknown>();
  let lastViewName = "";
  let lastViewInv: ((...args: unknown[]) => unknown) | null = null;
  let closed = false;

  const getStateId = () => getDV().getInt32(mPtr, true);
  const getStateName = () => stateNames.get(getStateId()) ?? "unknown";
  const getIsDone = () => getU8()[mPtr + 16] !== 0;

  const EMPTY_EMITS: Array<{ port: string; args: unknown[] }> = [];
  const readEmits = (): Array<{ port: string; args: unknown[] }> => {
    syncMemViews();
    const u32 = u32Ref!;
    const len = u32[mIdx + 19];
    if (len === 0) return EMPTY_EMITS;
    const itemsPtr = u32[mIdx + 18];
    const out = new Array<{ port: string; args: unknown[] }>(len);
    for (let i = 0; i < len; i++) {
      const ep = itemsPtr + i * 80;
      const ei = ep >>> 2;
      const pPtr = u32[ei];
      const pLen = u32[ei + 1];
      const argc = u32[ei + 2];
      const port = readStaticPort(pPtr, pLen);
      const args = new Array<unknown>(argc);
      for (let j = 0; j < argc; j++) {
        args[j] = unboxAt(ep + 16 + j * 8);
      }
      out[i] = { port, args };
    }
    return out;
  };

  const manifestSecs = [
    ...WebAssembly.Module.customSections(userMod, "verin.manifest"),
    ...WebAssembly.Module.customSections(userMod, "statescript.manifest"),
  ];
  const embeddedManifest =
    manifestSecs.length > 0 ? (JSON.parse(utf8Dec.decode(new Uint8Array(manifestSecs[0]))) as Record<string, any>) : undefined;

  const journal: Array<Record<string, any>> = Array.isArray(rs?.journal)
    ? JSON.parse(JSON.stringify(rs.journal))
    : [];
  const appendJournalEntry = (kind: string, detail: Record<string, unknown>) => {
    const prevHash = journal.length > 0 ? journal[journal.length - 1].hash : "genesis";
    const body = { seq: journal.length, kind, ...detail, prevHash };
    const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    journal.push({ ...body, hash });
  };
  if (!rs && recordJournal) {
    appendJournalEntry("init", { toState: getStateName() });
  }

  const getOutput = (): unknown => {
    const raw = getDV().getBigUint64(mPtr + 24, true);
    if (raw === VERIN_NULL) return undefined;
    return unboxVal(raw);
  };

  const readRootVars = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    if (!meta.rootFields) return out;
    const dv = getDV();
    for (const f of meta.rootFields) {
      out[f.name] =
        f.irType === "f64"
          ? dv.getFloat64(mPtr + f.offset, true)
          : unboxVal(dv.getBigUint64(mPtr + f.offset, true));
    }
    return out;
  };

  const getSnapshot = () => ({
    version: meta.version ?? "v1",
    state: getStateName(),
    done: getIsDone(),
    output: getOutput(),
    inputs: { ...inputs },
    rootVars: readRootVars(),
    stateVars: {},
    stateArgs: {},
    journal,
  });

  const snapProxy = {
    get version() { return meta.version ?? "v1"; },
    get state() { return getStateName(); },
    get done() { return getIsDone(); },
    get output() { return getOutput(); },
    get journal() { return journal; },
    get rootVars() { return readRootVars(); },
  };

  const runCheckedStep = (evName: string, id: number, evArgs: unknown[], needFuel = true): { ok: boolean; fuelUsed: number } => {
    const prevState = recordJournal ? getStateName() : "";
    const n = writeArgs(evArgs, true);
    let ok: boolean;
    try {
      ok = modExp.verin_machine_step_fast(mPtr, id, n > 0 ? argBufPtr : 0, n) !== 0;
    } catch (err) {
      if (getDV().getInt32(mPtr + 4, true) < 0) {
        throw new Error(`Fuel budget exceeded (limit=${fuelLimit})`);
      }
      throw err;
    }
    const fuelUsed = needFuel ? Math.max(0, fuelLimit - getDV().getInt32(mPtr + 4, true)) : 0;
    if (ok && checkInvariants && typeof modExp.verin_machine_check_invariants === "function") {
      const invRes: number = modExp.verin_machine_check_invariants(mPtr);
      if (invRes < 0) {
        const idx = -invRes - 1;
        const stName = getStateName();
        if (options.invariantErrorCtor) throw new options.invariantErrorCtor(idx, stName);
        throw new Error(`Invariant #${idx + 1} violated in state '${stName}'`);
      }
    }
    if (ok && recordJournal) {
      const nextState = getStateName();
      appendJournalEntry(nextState !== prevState ? "transition" : "event", {
        from: prevState,
        to: nextState,
        event: evName,
      });
    }
    return { ok, fuelUsed };
  };

  const resolveEvId = (evName: string): number | undefined => {
    const exact = eventIds[evName];
    if (exact !== undefined) return exact;
    let dot = evName.lastIndexOf(".");
    while (dot > 0) {
      const pref = eventIds[`${evName.slice(0, dot)}.*`];
      if (pref !== undefined) return pref;
      dot = evName.lastIndexOf(".", dot - 1);
    }
    return eventIds["*"];
  };

  const validateStepArgs = (
    method: string,
    evName: string,
    rawArgs: unknown,
    extraArgCount: number,
  ): unknown[] => {
    if (extraArgCount > 0) {
      throw new TypeError(
        `${method}("${evName}", args) expects an Array as the 2nd argument, got extra positional arguments. Use ${method}("${evName}", [...]) or call m.${evName}(...)`,
      );
    }
    if (rawArgs === undefined) return [];
    if (!Array.isArray(rawArgs)) {
      throw new TypeError(
        `${method}("${evName}", args) expects an Array for args, got ${typeof rawArgs}. Use ${method}("${evName}", [...]) or call m.${evName}(...)`,
      );
    }
    const expected = eventAritiesByName.get(evName);
    if (expected && expected.length > 0 && !expected.includes(rawArgs.length)) {
      throw new TypeError(
        `${method}("${evName}", args) expects ${expected.join(" or ")} arg(s), got ${rawArgs.length}`,
      );
    }
    return rawArgs;
  };

  const eventsApi: Record<string, (...args: unknown[]) => any> = {};
  const machine: WasmRtMachine = {
    meta,
    manifest: embeddedManifest,
    memory: memRef,
    machinePtr: mPtr,
    exports: modExp,
    rawExports: modExp,
    rtExports: rtExp,
    eventIds,
    events: eventsApi,
    snapshot: snapProxy,
    initialResult: { ok: true, state: getStateName(), done: getIsDone(), emits: readEmits(), snapshot: snapProxy, fuelUsed: 0 },
    getSnapshot,
    step(event: string | { name: string; args?: unknown[] }, args?: unknown[]): any {
      if (typeof event !== "string" && (typeof event !== "object" || event === null || typeof event.name !== "string")) {
        throw new TypeError(`step(event, args) expects an event name string or { name, args } object, got ${typeof event}`);
      }
      const evName = typeof event === "string" ? event : event.name;
      const evArgs =
        typeof event === "string"
          ? validateStepArgs("step", evName, args, Math.max(0, arguments.length - 2))
          : validateStepArgs("step", evName, event.args, Math.max(0, arguments.length - 1));
      const id = resolveEvId(evName);
      if (id === undefined) {
        return typeof event === "string"
          ? false
          : {
              ok: false,
              state: getStateName(),
              done: getIsDone(),
              emits: [],
              snapshot: snapProxy,
              fuelUsed: 0,
              refused: { reason: `Unhandled event '${evName}' in state '${getStateName()}'` },
            };
      }
      const { ok, fuelUsed } = runCheckedStep(evName, id, evArgs);
      if (typeof event === "string") return ok;
      return {
        ok,
        state: getStateName(),
        done: getIsDone(),
        emits: readEmits(),
        snapshot: snapProxy,
        fuelUsed,
        ...(ok ? {} : { refused: { reason: `Unhandled event '${evName}' in state '${getStateName()}'` } }),
      };
    },
    stepFast(eventName: string, args?: unknown[]) {
      if (typeof eventName !== "string") {
        throw new TypeError(`stepFast(eventName, args) expects an event name string, got ${typeof eventName}`);
      }
      const evArgs = validateStepArgs("stepFast", eventName, args, Math.max(0, arguments.length - 2));
      const id = resolveEvId(eventName);
      if (id === undefined) {
        return {
          ok: false,
          state: getStateName(),
          done: getIsDone(),
          emits: [],
          refused: { reason: `Unhandled event '${eventName}' in state '${getStateName()}'` },
        };
      }
      const { ok } = runCheckedStep(eventName, id, evArgs, false);
      const dv = getDV();
      const state = stateNames.get(dv.getInt32(mPtr, true)) ?? "unknown";
      const done = u8Ref![mPtr + 16] !== 0;
      return {
        ok,
        state,
        done,
        emits: readEmits(),
        ...(ok ? {} : { refused: { reason: `Unhandled event '${eventName}' in state '${state}'` } }),
      };
    },
    stepRaw(eventId: number, a0?: unknown, a1?: unknown, a2?: unknown): boolean {
      let evArgs: unknown[];
      if (arguments.length === 1) evArgs = [];
      else if (arguments.length === 2 && Array.isArray(a0)) evArgs = a0;
      else if (arguments.length === 2) evArgs = [a0];
      else if (arguments.length === 3) evArgs = [a0, a1];
      else evArgs = [a0, a1, a2];
      const n = writeArgs(evArgs, true);
      return stepFn(mPtr, eventId, n > 0 ? argBufPtr : 0, n) !== 0;
    },
    view(name: string, a0?: unknown, a1?: unknown, a2?: unknown, a3?: unknown): unknown {
      let inv: ((...args: unknown[]) => unknown) | undefined;
      if (name === lastViewName && lastViewInv !== null) {
        inv = lastViewInv;
      } else {
        inv = viewInvokers.get(name);
        if (!inv) {
          inv = makeViewInvoker(name);
          viewInvokers.set(name, inv);
        }
        lastViewName = name;
        lastViewInv = inv;
      }
      const argc = arguments.length;
      if (argc === 1) return inv();
      if (argc === 2) return inv(a0);
      if (argc === 3) return inv(a0, a1);
      if (argc === 4) return inv(a0, a1, a2);
      if (argc === 5) return inv(a0, a1, a2, a3);
      const rest = new Array<unknown>(argc - 1);
      for (let i = 1; i < argc; i++) rest[i - 1] = arguments[i];
      return inv(...rest);
    },
    rawView(name: string): (...args: unknown[]) => unknown {
      let inv = viewInvokers.get(name);
      if (!inv) {
        inv = makeViewInvoker(name);
        viewInvokers.set(name, inv);
      }
      return inv;
    },
    views(): Record<string, unknown> {
      const out: Record<string, unknown> = {};
      for (const v of meta.views) {
        if (v.paramKinds.length === 0) out[v.name] = this.view(v.name);
      }
      return out;
    },
    stateId: getStateId,
    stateName: getStateName,
    isDone: getIsDone,
    close(): void {
      if (closed) return;
      closed = true;
      modExp.verin_machine_free(mPtr);
      rtExp.verin_wasm_free_bytes(argBufPtr);
      rtExp.verin_wasm_free_bytes(strBufPtr);
    },
  };

  // Attach ergonomic direct methods: m.<viewName>(...args) and m.<eventName>(...args)
  // (skipping built-in machine properties to avoid collisions; m.events.<name> always available).
  for (const v of meta.views) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.name) && !(v.name in machine)) {
      const inv = makeViewInvoker(v.name);
      viewInvokers.set(v.name, inv);
      machine[v.name] = inv;
    }
  }
  for (const ef of meta.exportedFns ?? []) {
    const directFn = modExp[ef.exportName];
    if (typeof directFn !== "function") continue;
    const pKinds = ef.paramKinds;
    const minArity = ef.minArity ?? pKinds.length;
    const maxArity = pKinds.length;
    const rKind = ef.retKind;
    const convArg = (k: "f64" | "bool" | "val", idx: number) =>
      k === "f64"
        ? (x: unknown) => {
            if (typeof x !== "number" && typeof x !== "bigint" && typeof x !== "boolean") {
              throw new TypeError(`${ef.name}() arg ${idx} expects a number, got ${typeof x}`);
            }
            return Number(x);
          }
        : k === "bool"
          ? (x: unknown) => (x ? 1 : 0)
          : boxStepVal;
    const convOut: (r: any) => unknown =
      rKind === "f64" ? (r: any) => r : rKind === "bool" ? (r: any) => r !== 0 : unboxVal;
    const convs = pKinds.map((k, idx) => convArg(k, idx));
    const wrapper = (...args: unknown[]) => {
      if (args.length < minArity || args.length > maxArity) {
        const exp = minArity === maxArity ? `${maxArity}` : `${minArity}..${maxArity}`;
        throw new TypeError(`${ef.name}() expects ${exp} arg(s), got ${args.length}`);
      }
      strCursor = 0;
      const wasmArgs = convs.map((c, idx) => c(args[idx]));
      return convOut(directFn(mPtr, ...wasmArgs));
    };
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(ef.name) && !(ef.name in machine)) {
      machine[ef.name] = wrapper;
    }
  }
  for (const e of meta.events) {
    if (e.name === "*" || e.name.endsWith(".*") || e.name.startsWith("__timer_")) continue;
    const fn = (...args: unknown[]) => machine.step(e.name, args);
    eventsApi[e.name] = fn;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(e.name) && !(e.name in machine)) {
      machine[e.name] = fn;
    }
  }

  // Zero-copy host views for declared typed arrays & `soa Struct[]` buffers (#44)
  const makeTypedView = (elemType: string, ptr: number, len: number): any => {
    const buf = memRef.buffer;
    switch (elemType) {
      case "u8": case "bool": return new Uint8Array(buf, ptr, len);
      case "i8": return new Int8Array(buf, ptr, len);
      case "u16": return new Uint16Array(buf, ptr, len);
      case "i16": return new Int16Array(buf, ptr, len);
      case "u32": return new Uint32Array(buf, ptr, len);
      case "i32": return new Int32Array(buf, ptr, len);
      case "u64": return new BigUint64Array(buf, ptr, len);
      case "i64": return new BigInt64Array(buf, ptr, len);
      case "f32": return new Float32Array(buf, ptr, len);
      default: return new Float64Array(buf, ptr, len);
    }
  };
  const buffersApi: Record<string, any> = {};
  for (const bm of meta.buffers ?? []) {
    const lenFn = modExp[bm.lenExport];
    if (typeof lenFn !== "function") continue;
    if (bm.kind === "typed_array" && bm.ptrExport && bm.elemType) {
      const ptrFn = modExp[bm.ptrExport];
      if (typeof ptrFn !== "function") continue;
      const getView = () => {
        const ptr = (ptrFn(mPtr) as number) >>> 0;
        const len = (lenFn(mPtr) as number) >>> 0;
        return makeTypedView(bm.elemType!, ptr, len);
      };
      Object.defineProperty(buffersApi, bm.name, { enumerable: true, get: getView });
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(bm.name) && !(bm.name in machine)) {
        Object.defineProperty(machine, bm.name, { enumerable: true, get: getView });
      }
    } else if (bm.kind === "soa" && bm.fields) {
      const fMeta = bm.fields
        .map((f) => ({ ...f, ptrFn: modExp[f.ptrExport] }))
        .filter((f) => typeof f.ptrFn === "function");
      if (fMeta.length !== bm.fields.length) continue;
      const soaView: Record<string, any> = {
        get len(): number {
          return (lenFn(mPtr) as number) >>> 0;
        },
        set(index: number, row: Record<string, any>): void {
          const len = (lenFn(mPtr) as number) >>> 0;
          if (index < 0 || index >= len) throw new RangeError(`${bm.name}.set(${index}) out of bounds (len=${len})`);
          for (const f of fMeta) {
            if (!(f.name in row)) continue;
            const col = makeTypedView(f.elemType, (f.ptrFn(mPtr) as number) >>> 0, len);
            const v = row[f.name];
            col[index] = f.elemType === "i64" || f.elemType === "u64" ? BigInt(v) : f.elemType === "bool" ? (v ? 1 : 0) : v;
          }
        },
        get(index: number): Record<string, any> {
          const len = (lenFn(mPtr) as number) >>> 0;
          if (index < 0 || index >= len) throw new RangeError(`${bm.name}.get(${index}) out of bounds (len=${len})`);
          const out: Record<string, any> = {};
          for (const f of fMeta) {
            const col = makeTypedView(f.elemType, (f.ptrFn(mPtr) as number) >>> 0, len);
            out[f.name] = f.elemType === "bool" ? col[index] !== 0 : col[index];
          }
          return out;
        },
      };
      for (const f of fMeta) {
        Object.defineProperty(soaView, f.name, {
          enumerable: true,
          get: () => makeTypedView(f.elemType, (f.ptrFn(mPtr) as number) >>> 0, (lenFn(mPtr) as number) >>> 0),
        });
      }
      buffersApi[bm.name] = soaView;
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(bm.name) && !(bm.name in machine)) {
        machine[bm.name] = soaView;
      }
    }
  }
  machine.buffers = buffersApi;

  return machine;
}
