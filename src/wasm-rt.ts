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
const PRECOMPILED_RT_WASM_PATH = join(RUNTIME_DIR, "statescript_rt.wasm");

const SS_NULL = 0xfff8000000000000n;
const SS_FALSE = 0xfff9000000000000n;
const SS_TRUE = 0xfff9000000000001n;
const SS_TAG_MASK = 0xffff000000000000n;
const SS_TAG_STR = 0xfffa000000000000n;
const SS_TAG_LIST = 0xfffb000000000000n;
const SS_TAG_REC = 0xfffc000000000000n;
const SS_TAG_STRUCT = 0xfffd000000000000n;
const SS_TAG_TBUF = 0xfffe000000000000n;

let cachedRtModule: WebAssembly.Module | null = null;
const f64Scratch = new Float64Array(1);
const u64Scratch = new BigUint64Array(f64Scratch.buffer);
const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();

export interface BuildWasmRtOptions extends EmitLlvmOptions {
  /** Optimization level (`"O3"` default). */
  optLevel?: "O0" | "O1" | "O2" | "O3";
  /** Optional output path to write the compiled user `.wasm` file. */
  outPath?: string;
}

export interface WasmRtModuleMeta {
  states: Array<{ id: number; name: string }>;
  events: Array<{ id: number; name: string }>;
  views: Array<{
    id: number;
    name: string;
    exportName: string;
    paramKinds: Array<"f64" | "bool" | "val">;
    retKind: "f64" | "bool" | "val";
  }>;
  inputs: Array<{ name: string; setterName: string }>;
  rootFields?: Array<{ name: string; offset: number; irType: "f64" | "val" }>;
  capabilities?: string[];
  mode: ExecutionMode;
  fuelMetering?: string;
  version?: string;
}

export function readWasmRtMeta(wasmBytes: Uint8Array): WasmRtModuleMeta | null {
  try {
    const mod = new WebAssembly.Module(wasmBytes as unknown as BufferSource);
    const secs = WebAssembly.Module.customSections(mod, "statescript.wasmrt");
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
 * Compiles a checked StateScript program into a tiny user `.wasm` module (~4-12 KB)
 * that imports `memory` and all `ss_*` runtime functions directly from the precompiled
 * `runtime/statescript_rt.wasm` (WASM-to-WASM direct calls, zero JS crossings inside loops!).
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
  const enumNames = new Set((checked.program.enums ?? []).map((e) => e.name));

  const paramKind = (t?: string): "f64" | "bool" | "val" => {
    if (!t) return "val";
    const c = t.trim();
    if (SCALAR_NUM_TYPES.has(c) || enumNames.has(c)) return "f64";
    if (c === "bool") return "bool";
    return "val";
  };

  const meta: WasmRtModuleMeta = {
    states: ir.states.map((s) => ({ id: s.id, name: s.name })),
    events: ir.events.map((e) => ({ id: e.id, name: e.name })),
    views: (checked.program.views ?? []).map((vw, id) => ({
      id,
      name: vw.name,
      exportName: `ss_view_${sanitizeSym(vw.name)}`,
      paramKinds: vw.params.map((p) => paramKind(p.typeName)),
      retKind: paramKind(vw.typeName),
    })),
    inputs: ir.fields
      .filter((f) => f.scope === "input")
      .map((f) => ({ name: f.name, setterName: `ss_machine_set_input_${sanitizeSym(f.name)}` })),
    mode,
  };

  const workDir = mkdtempSync(join(tmpdir(), "statescript-wasmrt-"));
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

    // Place user module .data + 64KB stack starting at 131072 (above statescript_rt.wasm's [0..90KB]).
    // Dynamic malloc starts at max(262144, module.__heap_base) via ss_wasm_init_heap().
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
      if (!embedded) throw new Error("WASM module is missing custom section 'statescript.wasmrt'");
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
  let memRef: WebAssembly.Memory | null = null;
  let u8Ref: Uint8Array | null = null;
  let dvRef: DataView | null = null;
  const syncMemViews = () => {
    const buf = memRef!.buffer;
    if (!u8Ref || u8Ref.buffer !== buf) {
      u8Ref = new Uint8Array(buf);
      dvRef = new DataView(buf);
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
      ss_host_pow: (x: number, y: number) => Math.pow(x, y),
      ss_host_fmt_f64: (x: number, ptr: number, cap: number): number => {
        const s = Number.isFinite(x) ? Number(x.toPrecision(15)).toString() : String(x);
        const bytes = utf8Enc.encode(s);
        const n = Math.min(bytes.length, Math.max(0, cap - 1));
        const u8 = getU8();
        u8.set(bytes.subarray(0, n), ptr);
        u8[ptr + n] = 0;
        return n;
      },
      ss_host_regex_test: (sptr: number, slen: number, pptr: number, plen: number): number => {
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
      ss_host_now_ms: () => Date.now(),
      ss_host_random_bytes: (ptr: number, len: number) => {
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
  rtExp.ss_wasm_init_heap(modHeapBase);

  const mode = options.mode ?? meta.mode ?? "fast";
  const fuelLimit = options.fuelLimit ?? 50_000_000;
  const checkInvariants = options.checkInvariants ?? (mode === "safe");
  const recordJournal = options.recordJournal ?? (mode === "safe");
  // Pass fast_mode=1 so WASM doesn't unreachable-trap on invariants; JS invokes ss_machine_check_invariants and throws InvariantViolationError cleanly!
  const mPtr: number = modExp.ss_machine_new(fuelLimit, 1);

  // Scratch arg array (8 x u64 = 64 bytes) & bump string scratch buffer in WASM memory
  const argBufPtr: number = rtExp.ss_wasm_alloc_bytes(64);
  let strBufPtr: number = rtExp.ss_wasm_alloc_bytes(65536);
  let strBufCap = 65536;
  let strCursor = 0;

  const ensureStrBuf = (need: number) => {
    if (strCursor + need > strBufCap) {
      // Only resize when strCursor === 0 (never mid-call so earlier arg pointers stay valid)
      if (strCursor === 0) {
        rtExp.ss_wasm_free_bytes(strBufPtr);
        strBufCap = Math.max(need, strBufCap * 2);
        strBufPtr = rtExp.ss_wasm_alloc_bytes(strBufCap);
      } else {
        // Fallback: allocate in runtime arena directly via ss_wasm_alloc_bytes
        return -1;
      }
    }
    return strBufPtr + strCursor;
  };

  const boxF64 = (d: number): bigint => {
    f64Scratch[0] = d;
    return u64Scratch[0];
  };

  const unboxF64 = (v: bigint): number => {
    u64Scratch[0] = v;
    return f64Scratch[0];
  };

  // Zero-WASM-call string boxer for view() calls: writes 24-byte aligned SsStr header + UTF-8 bytes directly in linear memory!
  // Uses SS_STR_ARENA (2) so ss_promote copies if ever promoted, and resets via strCursor = 0 on next call.
  const boxViewVal = (val: unknown): bigint => {
    if (val === null || val === undefined) return SS_NULL;
    if (typeof val === "boolean") return val ? SS_TRUE : SS_FALSE;
    if (typeof val === "number") return boxF64(val);
    if (typeof val === "string") {
      const n = val.length;
      const maxBytes = n * 3 + 1;
      const base = ensureStrBuf(24 + maxBytes);
      if (base < 0) {
        const enc = utf8Enc.encode(val);
        const p: number = rtExp.ss_wasm_alloc_bytes(enc.length + 1);
        getU8().set(enc, p);
        getU8()[p + enc.length] = 0;
        const sv = rtExp.ss_wasm_make_str(mPtr, p, enc.length) as bigint;
        rtExp.ss_wasm_free_bytes(p);
        return sv;
      }
      const dataPtr = base + 24;
      const u8 = getU8();
      let byteLen = n;
      let ascii = true;
      for (let i = 0; i < n; i++) {
        const c = val.charCodeAt(i);
        if (c > 127) { ascii = false; break; }
        u8[dataPtr + i] = c;
      }
      if (!ascii) {
        const enc = utf8Enc.encode(val);
        byteLen = enc.length;
        u8.set(enc, dataPtr);
      }
      u8[dataPtr + byteLen] = 0;
      const dv = getDV();
      dv.setUint32(base + 0, 1, true);                      // rc = 1
      dv.setUint32(base + 4, byteLen, true);                // len
      dv.setUint32(base + 8, ascii ? 3 : 2, true);          // flags = SS_STR_ARENA | (ascii ? SS_STR_ASCII : 0)
      dv.setUint32(base + 12, 0, true);                     // hash = 0 (lazy)
      dv.setUint32(base + 16, dataPtr, true);               // ptr
      strCursor = (base - strBufPtr) + ((24 + byteLen + 1 + 7) & ~7);
      return SS_TAG_STR | BigInt(base);
    }
    if (val instanceof Uint8Array) {
      const tb = rtExp.ss_tbuf_new(mPtr, 0, val.length, val.length > 8 ? val.length : 8, 0, SS_NULL) as bigint;
      const ptr: number = rtExp.ss_wasm_tbuf_ptr(tb);
      getU8().set(val, ptr);
      return tb;
    }
    // Arrays / plain records: decode via JSON inside WASM once on entry
    const json = JSON.stringify(val);
    const enc = utf8Enc.encode(json);
    const base = ensureStrBuf(24 + enc.length + 1);
    const dataPtr = base >= 0 ? base + 24 : rtExp.ss_wasm_alloc_bytes(enc.length + 1);
    getU8().set(enc, dataPtr);
    getU8()[dataPtr + enc.length] = 0;
    if (base >= 0) strCursor = (base - strBufPtr) + ((24 + enc.length + 1 + 7) & ~7);
    const jsStr = rtExp.ss_str_lit(mPtr, dataPtr, enc.length) as bigint;
    const dec = rtExp.ss_json_decode(mPtr, jsStr) as bigint;
    if (base < 0) rtExp.ss_wasm_free_bytes(dataPtr);
    return dec;
  };

  // Durable-safe boxer for step() & inputs:
  // Strings use zero-malloc strBufPtr with SS_STR_ARENA (outside h->arena so ss_rt_reset_step
  // won't clobber them, yet ss_promote copies them if stored durably!).
  // Lists/records decoded into h->arena are promoted so they survive ss_rt_reset_step.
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
    if ((v & SS_TAG_MASK) >= SS_TAG_STR) {
      return rtExp.ss_promote(mPtr, v) as bigint;
    }
    return v;
  };

  const readSsStrAt = (sPtr: number): string => {
    const dv = getDV();
    const u8 = u8Ref!;
    const len = dv.getUint32(sPtr + 4, true);
    if (len === 0) return "";
    const flags = dv.getUint32(sPtr + 8, true);
    const dataPtr = dv.getUint32(sPtr + 16, true);
    if ((flags & 1) !== 0 && len <= 48) {
      // Fast inline ASCII path (avoids TextDecoder allocation for short keys/values)
      let out = "";
      for (let i = 0; i < len; i++) out += String.fromCharCode(u8[dataPtr + i]);
      return out;
    }
    return utf8Dec.decode(u8.subarray(dataPtr, dataPtr + len));
  };

  const unboxVal = (raw: bigint): unknown => {
    const v = BigInt.asUintN(64, raw);
    const tag = v & SS_TAG_MASK;
    if (tag < SS_NULL) return unboxF64(v);
    if (v === SS_NULL) return null;
    if (v === SS_FALSE) return false;
    if (v === SS_TRUE) return true;
    const ptr = Number(v & 0xffffffffn);
    if (tag === SS_TAG_STR) {
      return readSsStrAt(ptr);
    }
    if (tag === SS_TAG_TBUF) {
      const dv = getDV();
      const len = dv.getUint32(ptr + 4, true);
      const elemKind = u8Ref![ptr + 16];
      const dataPtr = dv.getUint32(ptr + 20, true);
      if (elemKind === 0) return u8Ref!.slice(dataPtr, dataPtr + len);
      const jv = rtExp.ss_json_encode(mPtr, v) as bigint;
      return JSON.parse(readSsStrAt(Number(jv & 0xffffffffn)));
    }
    if (tag === SS_TAG_LIST) {
      const dv = getDV();
      const len = dv.getUint32(ptr + 4, true);
      const itemsPtr = dv.getUint32(ptr + 16, true);
      const out = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        out[i] = unboxVal(dv.getBigUint64(itemsPtr + i * 8, true));
      }
      return out;
    }
    if (tag === SS_TAG_REC) {
      const dv = getDV();
      const len = dv.getUint32(ptr + 4, true);
      const cap = dv.getUint32(ptr + 12, true);
      const flags = dv.getUint32(ptr + 16, true);
      if ((flags & (256 | 512)) !== 0) {
        const jv = rtExp.ss_json_encode(mPtr, v) as bigint;
        return JSON.parse(readSsStrAt(Number(jv & 0xffffffffn)));
      }
      const entriesPtr = dv.getUint32(ptr + 20, true);
      const out: Record<string, unknown> = {};
      if ((flags & 8) !== 0) {
        // SS_REC_FLAT: dense entries[0..len-1]
        for (let i = 0; i < len; i++) {
          const ep = entriesPtr + i * 24;
          const kPtr = dv.getUint32(ep, true);
          const val = dv.getBigUint64(ep + 8, true);
          out[readSsStrAt(kPtr)] = unboxVal(val);
        }
      } else {
        // Hash table: entries[0..cap-1] with state === 1
        for (let i = 0; i < cap; i++) {
          const ep = entriesPtr + i * 24;
          if (u8Ref![ep + 20] === 1) {
            const kPtr = dv.getUint32(ep, true);
            const val = dv.getBigUint64(ep + 8, true);
            out[readSsStrAt(kPtr)] = unboxVal(val);
          }
        }
      }
      return out;
    }
    if (tag === SS_TAG_STRUCT) {
      const dv = getDV();
      const descPtr = dv.getUint32(ptr + 8, true);
      const nfields = dv.getUint32(descPtr + 8, true);
      const namesPtr = dv.getUint32(descPtr + 12, true);
      const out: Record<string, unknown> = {};
      for (let i = 0; i < nfields; i++) {
        const kPtr = dv.getUint32(namesPtr + i * 4, true);
        const val = dv.getBigUint64(ptr + 16 + i * 8, true);
        out[readSsStrAt(kPtr)] = unboxVal(val);
      }
      return out;
    }
    return null;
  };

  // Set inputs
  for (const inp of meta.inputs) {
    if (inp.name in inputs && typeof modExp[inp.setterName] === "function") {
      strCursor = 0;
      modExp[inp.setterName](mPtr, boxStepVal(inputs[inp.name]));
    }
  }
  modExp.ss_machine_start(mPtr);

  const eventIds: Record<string, number> = {};
  for (const e of meta.events) eventIds[e.name] = e.id;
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
          rtExp.ss_store_durable(mPtr, mPtr + f.offset, bv);
        }
      }
    }
  }

  const writeArgs = (args: unknown[], forStep: boolean): number => {
    const n = Math.min(args.length, 8);
    if (n === 0) return 0;
    strCursor = 0;
    const boxed: bigint[] = new Array(n);
    for (let i = 0; i < n; i++) {
      boxed[i] = forStep ? boxStepVal(args[i]) : boxViewVal(args[i]);
    }
    const dv = getDV();
    for (let i = 0; i < n; i++) {
      dv.setBigUint64(argBufPtr + i * 8, boxed[i], true);
    }
    return n;
  };

  const stepFn = mode === "raw" && typeof modExp.ss_machine_step_raw === "function"
    ? modExp.ss_machine_step_raw
    : modExp.ss_machine_step_fast;

  const makeViewInvoker = (name: string): ((...args: unknown[]) => unknown) => {
    const vm = viewByName.get(name);
    if (!vm) throw new Error(`Unknown view '${name}'`);
    const directFn = modExp[vm.exportName];
    const pKinds = vm.paramKinds;
    const rKind = vm.retKind;

    const evalGeneric = (...args: unknown[]) => {
      rtExp.ss_rt_reset_step(mPtr);
      const n = writeArgs(args, false);
      const res = modExp.ss_machine_eval_view(mPtr, vm.id, n > 0 ? argBufPtr : 0, n) as bigint;
      return unboxVal(res);
    };

    // Fast path: direct typed `ss_view_<name>` when caller passes exact arity and no scalar-struct out-param
    if (typeof directFn === "function" && directFn.length === pKinds.length + 1) {
      const convOut = (r: any): unknown =>
        rKind === "f64" ? Number(r) : rKind === "bool" ? r !== 0 : unboxVal(r as bigint);

      if (pKinds.length === 0) {
        return function () {
          rtExp.ss_rt_reset_step(mPtr);
          return convOut(directFn(mPtr));
        };
      }
      if (pKinds.length === 1) {
        const k0 = pKinds[0];
        return function (a0?: unknown) {
          if (arguments.length !== 1) return evalGeneric(...Array.from(arguments));
          rtExp.ss_rt_reset_step(mPtr);
          strCursor = 0;
          const v0 = k0 === "f64" ? Number(a0) : k0 === "bool" ? (a0 ? 1 : 0) : boxViewVal(a0);
          return convOut(directFn(mPtr, v0));
        };
      }
      if (pKinds.length === 2) {
        const [k0, k1] = pKinds;
        return function (a0?: unknown, a1?: unknown) {
          if (arguments.length !== 2) return evalGeneric(...Array.from(arguments));
          rtExp.ss_rt_reset_step(mPtr);
          strCursor = 0;
          const v0 = k0 === "f64" ? Number(a0) : k0 === "bool" ? (a0 ? 1 : 0) : boxViewVal(a0);
          const v1 = k1 === "f64" ? Number(a1) : k1 === "bool" ? (a1 ? 1 : 0) : boxViewVal(a1);
          return convOut(directFn(mPtr, v0, v1));
        };
      }
      if (pKinds.length === 3) {
        const [k0, k1, k2] = pKinds;
        return function (a0?: unknown, a1?: unknown, a2?: unknown) {
          if (arguments.length !== 3) return evalGeneric(...Array.from(arguments));
          rtExp.ss_rt_reset_step(mPtr);
          strCursor = 0;
          const v0 = k0 === "f64" ? Number(a0) : k0 === "bool" ? (a0 ? 1 : 0) : boxViewVal(a0);
          const v1 = k1 === "f64" ? Number(a1) : k1 === "bool" ? (a1 ? 1 : 0) : boxViewVal(a1);
          const v2 = k2 === "f64" ? Number(a2) : k2 === "bool" ? (a2 ? 1 : 0) : boxViewVal(a2);
          return convOut(directFn(mPtr, v0, v1, v2));
        };
      }
    }

    return evalGeneric;
  };

  const viewInvokers = new Map<string, (...args: unknown[]) => unknown>();
  let closed = false;

  const getStateId = () => getDV().getInt32(mPtr, true);
  const getStateName = () => stateNames.get(getStateId()) ?? "unknown";
  const getIsDone = () => getU8()[mPtr + 16] !== 0;

  const EMPTY_EMITS: Array<{ port: string; args: unknown[] }> = [];
  const readEmits = (): Array<{ port: string; args: unknown[] }> => {
    const dv = getDV();
    const len = dv.getUint32(mPtr + 76, true);
    if (len === 0) return EMPTY_EMITS;
    const itemsPtr = dv.getUint32(mPtr + 72, true);
    const u8 = u8Ref!;
    const out = new Array<{ port: string; args: unknown[] }>(len);
    for (let i = 0; i < len; i++) {
      const ep = itemsPtr + i * 80;
      const pPtr = dv.getUint32(ep, true);
      const pLen = dv.getUint32(ep + 4, true);
      const argc = dv.getUint32(ep + 8, true);
      const port = utf8Dec.decode(u8.subarray(pPtr, pPtr + pLen));
      const args = new Array<unknown>(argc);
      for (let j = 0; j < argc; j++) {
        args[j] = unboxVal(dv.getBigUint64(ep + 16 + j * 8, true));
      }
      out[i] = { port, args };
    }
    return out;
  };

  const manifestSecs = WebAssembly.Module.customSections(userMod, "statescript.manifest");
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
    if (raw === SS_NULL) return undefined;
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

  const runCheckedStep = (evName: string, id: number, evArgs: unknown[]): { ok: boolean; fuelUsed: number } => {
    const prevState = getStateName();
    const n = writeArgs(evArgs, true);
    getDV().setInt32(mPtr + 4, fuelLimit, true);
    let ok: boolean;
    try {
      ok = modExp.ss_machine_step_fast(mPtr, id, n > 0 ? argBufPtr : 0, n) !== 0;
    } catch (err) {
      if (getDV().getInt32(mPtr + 4, true) < 0) {
        throw new Error(`Fuel budget exceeded (limit=${fuelLimit})`);
      }
      throw err;
    }
    const rem = getDV().getInt32(mPtr + 4, true);
    const fuelUsed = Math.max(0, fuelLimit - rem);
    if (ok && checkInvariants && typeof modExp.ss_machine_check_invariants === "function") {
      const invRes: number = modExp.ss_machine_check_invariants(mPtr);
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

  return {
    meta,
    manifest: embeddedManifest,
    memory: memRef,
    machinePtr: mPtr,
    exports: modExp,
    rawExports: modExp,
    rtExports: rtExp,
    eventIds,
    snapshot: snapProxy,
    initialResult: { ok: true, state: getStateName(), done: getIsDone(), emits: readEmits(), snapshot: snapProxy, fuelUsed: 0 },
    getSnapshot,
    step(event: string | { name: string; args?: unknown[] }, args: unknown[] = []): any {
      const evName = typeof event === "string" ? event : event.name;
      const evArgs = typeof event === "string" ? args : (event.args ?? []);
      const id = eventIds[evName] ?? eventIds["*"];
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
    stepFast(eventName: string, args: unknown[] = []) {
      const id = eventIds[eventName] ?? eventIds["*"];
      if (id === undefined) {
        return {
          ok: false,
          state: getStateName(),
          done: getIsDone(),
          emits: [],
          refused: { reason: `Unhandled event '${eventName}' in state '${getStateName()}'` },
        };
      }
      const { ok } = runCheckedStep(eventName, id, args);
      return {
        ok,
        state: getStateName(),
        done: getIsDone(),
        emits: readEmits(),
        ...(ok ? {} : { refused: { reason: `Unhandled event '${eventName}' in state '${getStateName()}'` } }),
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
    view(name: string, ...args: unknown[]): unknown {
      let inv = viewInvokers.get(name);
      if (!inv) {
        inv = makeViewInvoker(name);
        viewInvokers.set(name, inv);
      }
      return inv(...args);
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
      modExp.ss_machine_free(mPtr);
      rtExp.ss_wasm_free_bytes(argBufPtr);
      rtExp.ss_wasm_free_bytes(strBufPtr);
    },
  };
}
