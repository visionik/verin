import type { CheckedProgram } from "./checker.ts";
import { buildIr } from "./ir.ts";
import { readManifest, type EmbeddedManifest } from "./host.ts";
import { normalizeSymbolPrefix } from "./llvm-emit.ts";
import { collectExposedBuffers, readWasmRtMeta, type WasmRtBufferMeta } from "./wasm-rt.ts";

export interface BindgenOptions {
  /** PascalCase name for generated types (default: "Machine") */
  name?: string;
  /** Import path to statescript runtime (default: "statescript") */
  runtimeImport?: string;
  /** Relative path to `.wasm` file loaded at runtime (default: "./machine.wasm") */
  wasmFile?: string;
  /** Embed the `.wasm` bytes directly as base64 in the generated wrapper (zero external file lookup!) */
  inlineWasm?: boolean;
}

export type NativeBindgenLang = "python" | "go" | "rust" | "node" | "swift" | "cs" | "csharp";

export interface NativeBindgenOptions {
  /** PascalCase name for generated wrapper (default: "Machine") */
  name?: string;
  /** Target FFI language: `"python"`, `"go"`, `"rust"`, or `"node"` (N-API C addon). */
  lang: NativeBindgenLang;
  /** Path to compiled native shared library (default: "./libmachine.so"). */
  libPath?: string;
  /** C header filename (default: "machine.h"). */
  headerFile?: string;
  /** C symbol prefix matching `verin compile --prefix <name>` (default: `"verin_"`). */
  symbolPrefix?: string;
  /** Emit a self-contained POSIX `dlopen(RTLD_LOCAL)`/`dlsym` Rust loader instead of static `extern "C"` linkage. */
  dlopen?: boolean;
}

function pascalCase(raw: string): string {
  const parts = raw.replace(/\.(verin|st|wasm|so|dylib|dll|ts|js|py|go|rs|c|h)$/i, "").split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.length === 0) return "Machine";
  return parts.map((p) => p[0].toUpperCase() + p.slice(1)).join("");
}

function pascalCaseIdent(raw: string): string {
  const parts = raw.replace(/\*/g, "Wildcard").split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.length === 0) return "Unnamed";
  return parts.map((p) => p[0].toUpperCase() + p.slice(1)).join("");
}

function snakeCaseIdent(raw: string): string {
  const s = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/\*/g, "wildcard")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return s || "unnamed";
}

function uniqueConst(seen: Set<string>, base: string): string {
  let sym = base;
  let n = 2;
  while (seen.has(sym)) sym = `${base}_${n++}`;
  seen.add(sym);
  return sym;
}

/**
 * Generates a strongly typed, Node 22 native TypeScript (`erasableSyntaxOnly`) wrapper
 * from a compiled Verin `.wasm` binary's embedded capability manifest.
 */
function tsType(stType?: string, bitsetNames?: Set<string>): string {
  if (!stType) return "unknown";
  const raw = stType.trim();
  if (raw.endsWith("?")) return `${tsType(raw.slice(0, -1), bitsetNames)} | null`;
  if (raw.endsWith("[]")) return `Array<${tsType(raw.slice(0, -2), bitsetNames)}>`;
  if (bitsetNames?.has(raw)) return "number";
  switch (raw) {
    case "int":
    case "float":
    case "u8":
    case "i8":
    case "u16":
    case "i16":
    case "u32":
    case "i32":
    case "u64":
    case "i64":
    case "f32":
    case "f64":
      return "number";
    case "bool":
    case "boolean":
      return "boolean";
    case "str":
    case "string":
      return "string";
    case "bytes":
      return "Uint8Array";
    default:
      return "unknown";
  }
}

export function generateTypeScriptBindings(
  wasmBytes: Uint8Array,
  options: BindgenOptions = {},
): string {
  const manifest: EmbeddedManifest = readManifest(wasmBytes);
  const name = pascalCase(options.name ?? "Machine");
  const runtimeImport = options.runtimeImport ?? "verin";
  const wasmFile = options.wasmFile ?? "./machine.wasm";
  const inlineWasm = options.inlineWasm ?? false;

  const stateUnion =
    manifest.states.length > 0
      ? manifest.states.map((s) => JSON.stringify(s.name)).join(" | ")
      : "string";

  const eventNames = Array.from(
    new Set(
      manifest.states
        .flatMap((s) => s.events)
        .filter((e) => e !== "*" && !e.startsWith("__timer_")),
    ),
  );
  const eventUnion =
    eventNames.length > 0
      ? eventNames.map((ev) => `  | { name: ${JSON.stringify(ev)}; args?: unknown[] }`).join("\n")
      : "  | { name: string; args?: unknown[] }";

  const emitUnion =
    manifest.emits.length > 0
      ? manifest.emits.map((e) => JSON.stringify(e)).join(" | ")
      : "string";

  const bitsetList = manifest.bitsets ?? [];
  const bitsetNames = new Set(bitsetList.map((b) => b.name));
  const bitsetDecls: string[] = [];
  for (const bs of bitsetList) {
    bitsetDecls.push(`export const ${bs.name} = {`);
    bitsetDecls.push(`  NONE: 0,`);
    for (const f of bs.flags) {
      bitsetDecls.push(`  ${f.name}: ${f.mask >>> 0},`);
    }
    bitsetDecls.push(`  ALL: ${bs.allMask >>> 0},`);
    bitsetDecls.push(`} as const;`, "");
  }

  const inputsFields =
    manifest.inputs.length > 0
      ? manifest.inputs
          .map((inp) => `  ${inp.name}${inp.hasDefault ? "?" : ""}: ${tsType(inp.typeName, bitsetNames)};`)
          .join("\n")
      : "  [key: string]: unknown;";

  const varsFields =
    manifest.vars.length > 0
      ? manifest.vars
          .filter((v) => !v.name.startsWith("__"))
          .map((v) => `  ${v.name}: ${tsType(v.typeName, bitsetNames)};`)
          .join("\n")
      : "  [key: string]: unknown;";

  const zeroArgViews = (manifest.views ?? []).filter((v) => v.params.length === 0);
  const paramViews = (manifest.views ?? []).filter((v) => v.params.length > 0);
  const viewsFields =
    zeroArgViews.length > 0
      ? zeroArgViews.map((v) => `  readonly ${v.name}: ${tsType(v.typeName, bitsetNames)};`).join("\n")
      : "";

  const paramViewFns = paramViews.map((v) => {
    const fnName = `view${pascalCaseIdent(v.name)}`;
    const specs = v.paramTypes ?? v.params.map((p) => ({ name: p, typeName: undefined, hasDefault: false }));
    const tsParams = specs
      .map((p) => `${p.name}${p.hasDefault ? "?" : ""}: ${tsType(p.typeName, bitsetNames)}`)
      .join(", ");
    const argPass = specs.map((p) => p.name).join(", ");
    const ret = tsType(v.typeName, bitsetNames);
    return [
      "",
      `export function ${fnName}(snapshot: Snapshot, ${tsParams}, options?: HostOptions): ${ret} {`,
      `  return evalView(WASM_BYTES, snapshot, ${JSON.stringify(v.name)}, [${argPass}], options) as ${ret};`,
      `}`,
    ].join("\n");
  });

  const capList = manifest.capabilities.map((c) => JSON.stringify(c)).join(", ");

  const rtMeta = readWasmRtMeta(wasmBytes);
  const rtBuffers = rtMeta?.buffers ?? [];
  const rtExportedFns = rtMeta?.exportedFns ?? [];
  const hasZeroCopyApi = rtBuffers.length > 0 || rtExportedFns.length > 0;
  const tsTypedArrayName = (el?: string): string => {
    switch (el) {
      case "u8": case "bool": return "Uint8Array";
      case "i8": return "Int8Array";
      case "u16": return "Uint16Array";
      case "i16": return "Int16Array";
      case "u32": return "Uint32Array";
      case "i32": return "Int32Array";
      case "u64": return "BigUint64Array";
      case "i64": return "BigInt64Array";
      case "f32": return "Float32Array";
      default: return "Float64Array";
    }
  };
  const tsElemScalar = (el: string): string =>
    el === "bool" ? "boolean" : el === "i64" || el === "u64" ? "bigint" : "number";
  const tsKindType = (k: "f64" | "bool" | "val"): string =>
    k === "f64" ? "number" : k === "bool" ? "boolean" : "unknown";

  const lines: string[] = [
    `// Auto-generated by \`verin bindgen\` (version ${manifest.version})`,
    `// Required capabilities: [${manifest.capabilities.join(", ") || "none"}]`,
    ...(inlineWasm ? [] : [`import { readFileSync } from "node:fs";`]),
    `import {`,
    `  initMachine,`,
    `  stepMachine,`,
    `  createLiveMachine,`,
    `  migrateMachine,`,
    ...(hasZeroCopyApi ? [`  createWasmRtMachine,`] : []),
    ...(viewsFields ? [`  evalViews,`] : []),
    ...(paramViews.length > 0 ? [`  evalView,`] : []),
    `  type HostOptions,`,
    `  type LiveMachine,`,
    `  type Snapshot,`,
    `  type StepResult,`,
    `} from ${JSON.stringify(runtimeImport)};`,
    "",
    `export type ${name}State = ${stateUnion};`,
    "",
    `export type ${name}Event =`,
    eventUnion + ";",
    "",
    `export type ${name}EmitPort = ${emitUnion};`,
    "",
    `export interface ${name}Inputs {`,
    inputsFields,
    `}`,
    "",
    `export interface ${name}Vars {`,
    varsFields || "  [key: string]: unknown;",
    `}`,
    ...(viewsFields ? ["", `export interface ${name}Views {`, viewsFields, `}`] : []),
    "",
    ...bitsetDecls,
    `export const ${name}Capabilities = [${capList}] as const;`,
    "",
  ];

  if (inlineWasm) {
    const b64 = Buffer.from(wasmBytes).toString("base64");
    lines.push(`const WASM_BYTES = new Uint8Array(Buffer.from(${JSON.stringify(b64)}, "base64"));`);
  } else {
    lines.push(
      `const WASM_BYTES = new Uint8Array(readFileSync(new URL(${JSON.stringify(wasmFile)}, import.meta.url)));`,
    );
  }

  lines.push(
    "",
    `export function init${name}(inputs: ${name}Inputs = {} as ${name}Inputs, options?: HostOptions): StepResult {`,
    `  return initMachine(WASM_BYTES, inputs as Record<string, unknown>, options);`,
    `}`,
    "",
    `export function step${name}(snapshot: Snapshot, event: ${name}Event, options?: HostOptions): StepResult {`,
    `  return stepMachine(WASM_BYTES, snapshot, event, options);`,
    `}`,
    "",
    `export function createLive${name}(inputs: ${name}Inputs = {} as ${name}Inputs, options?: HostOptions, restored?: Snapshot): LiveMachine {`,
    `  return createLiveMachine(WASM_BYTES, inputs as Record<string, unknown>, options, restored);`,
    `}`,
    "",
    `export function migrate${name}(oldSnapshot: Snapshot, options?: HostOptions): StepResult {`,
    `  return migrateMachine(WASM_BYTES, oldSnapshot, options);`,
    `}`,
    ...(viewsFields
      ? [
          "",
          `export function views${name}(snapshot: Snapshot, options?: HostOptions): ${name}Views {`,
          `  return evalViews(WASM_BYTES, snapshot, options) as unknown as ${name}Views;`,
          `}`,
        ]
      : []),
    ...paramViewFns,
    ...(hasZeroCopyApi
      ? (() => {
          const zc: string[] = [""];
          const emittedStructs = new Set<string>();
          for (const bm of rtBuffers) {
            if (bm.kind === "soa" && bm.structName && bm.fields && !emittedStructs.has(bm.structName)) {
              emittedStructs.add(bm.structName);
              zc.push(`export interface ${bm.structName} {`);
              for (const f of bm.fields) zc.push(`  ${f.name}: ${tsElemScalar(f.elemType)};`);
              zc.push(`}`, "");
            }
          }
          zc.push(`export interface ${name}Instance {`);
          for (const bm of rtBuffers) {
            if (bm.kind === "typed_array") {
              zc.push(`  readonly ${bm.name}: ${tsTypedArrayName(bm.elemType)};`);
            } else if (bm.kind === "soa" && bm.structName && bm.fields) {
              zc.push(`  readonly ${bm.name}: {`);
              zc.push(`    readonly len: number;`);
              for (const f of bm.fields) zc.push(`    readonly ${f.name}: ${tsTypedArrayName(f.elemType)};`);
              zc.push(`    set(index: number, row: ${bm.structName}): void;`);
              zc.push(`    get(index: number): ${bm.structName};`);
              zc.push(`  };`);
            }
          }
          for (const ef of rtExportedFns) {
            const ps = ef.paramKinds.map((k, idx) => `a${idx}: ${tsKindType(k)}`).join(", ");
            zc.push(`  ${ef.name}(${ps}): ${tsKindType(ef.retKind)};`);
          }
          for (const vw of rtMeta?.views ?? []) {
            const ps = vw.paramKinds.map((k, idx) => `a${idx}: ${tsKindType(k)}`).join(", ");
            zc.push(`  ${vw.name}(${ps}): ${tsKindType(vw.retKind)};`);
          }
          zc.push(`  close(): void;`);
          zc.push(`}`, "");
          zc.push(`export function create${name}(inputs: ${name}Inputs = {} as ${name}Inputs): ${name}Instance {`);
          zc.push(`  return createWasmRtMachine(WASM_BYTES, inputs as Record<string, unknown>) as unknown as ${name}Instance;`);
          zc.push(`}`);
          return zc;
        })()
      : []),
    "",
  );

  return lines.join("\n");
}

function sanitizeCIdent(s: string): string {
  return s.replace(/\*/g, "wildcard").replace(/[^a-zA-Z0-9_]/g, "_");
}

/**
 * Generates native FFI bindings (Python ctypes, Go cgo, Rust FFI, or Node N-API C addon)
 * wrapping a Verin LLVM-compiled shared library (`--target native`).
 */
export function generateNativeBindings(
  checked: CheckedProgram,
  options: NativeBindgenOptions,
): string {
  const ir = buildIr(checked);
  const name = pascalCase(options.name ?? "Machine");
  const libPath = options.libPath ?? `./lib${sanitizeCIdent(options.name ?? "machine").toLowerCase()}.so`;
  const headerFile = options.headerFile ?? "machine.h";
  const inputs = ir.fields.filter((f) => f.scope === "input");
  const bitsets = checked.program.bitsets ?? [];
  const pfx = normalizeSymbolPrefix(options.symbolPrefix);
  const exposedBuffers = collectExposedBuffers(checked);
  const exportedFns = checked.program.fns.filter((fn) => fn.isExported && !fn.typeParams?.length && !fn.methodOf);
  const numTypes = new Set(["int", "float", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64"]);

  if (options.lang === "swift") {
    const swiftElem = (el?: string): string => {
      switch (el) {
        case "u8": case "bool": return "UInt8";
        case "i8": return "Int8";
        case "u16": return "UInt16";
        case "i16": return "Int16";
        case "u32": return "UInt32";
        case "i32": return "Int32";
        case "u64": return "UInt64";
        case "i64": return "Int64";
        case "f32": return "Float";
        default: return "Double";
      }
    };
    const swiftTy = (t?: string): string => {
      const c = (t ?? "").trim();
      if (numTypes.has(c)) return "Double";
      if (c === "bool") return "Bool";
      return "UInt64";
    };
    const decls: string[] = [
      `@_silgen_name("${pfx}machine_new") private func _verin_new(_ fuel: Int32, _ fast: UInt8) -> OpaquePointer`,
      `@_silgen_name("${pfx}machine_start") private func _verin_start(_ m: OpaquePointer)`,
      `@_silgen_name("${pfx}machine_free") private func _verin_free(_ m: OpaquePointer)`,
    ];
    const structsOut: string[] = [];
    const seenSt = new Set<string>();
    const methodsOut: string[] = [];
    for (const bm of exposedBuffers) {
      const sym = sanitizeCIdent(bm.name);
      decls.push(`@_silgen_name("${pfx}buf_len_${sym}") private func _buf_len_${sym}(_ m: OpaquePointer) -> Int32`);
      if (bm.kind === "typed_array") {
        const sEl = swiftElem(bm.elemType);
        decls.push(`@_silgen_name("${pfx}buf_ptr_${sym}") private func _buf_ptr_${sym}(_ m: OpaquePointer) -> UnsafeMutablePointer<${sEl}>`);
        methodsOut.push(
          `    public var ${bm.name}: UnsafeMutableBufferPointer<${sEl}> {`,
          `        UnsafeMutableBufferPointer(start: _buf_ptr_${sym}(ptr), count: Int(_buf_len_${sym}(ptr)))`,
          `    }`,
        );
      } else if (bm.kind === "soa" && bm.structName && bm.fields) {
        if (!seenSt.has(bm.structName)) {
          seenSt.add(bm.structName);
          structsOut.push(
            `public struct ${bm.structName} {`,
            ...bm.fields.map((f) => `    public var ${f.name}: ${swiftElem(f.elemType)}`),
            `    public init(${bm.fields.map((f) => `${f.name}: ${swiftElem(f.elemType)}`).join(", ")}) {`,
            ...bm.fields.map((f) => `        self.${f.name} = ${f.name}`),
            `    }`,
            `}`,
            ``,
          );
        }
        for (const f of bm.fields) {
          const sEl = swiftElem(f.elemType);
          const fsym = sanitizeCIdent(f.name);
          decls.push(`@_silgen_name("${pfx}buf_ptr_${sym}_${fsym}") private func _buf_ptr_${sym}_${fsym}(_ m: OpaquePointer) -> UnsafeMutablePointer<${sEl}>`);
        }
        const viewClass = `${pascalCaseIdent(bm.name)}View`;
        structsOut.push(
          `public struct ${viewClass} {`,
          `    private let ptr: OpaquePointer`,
          `    fileprivate init(_ ptr: OpaquePointer) { self.ptr = ptr }`,
          `    public var count: Int { Int(_buf_len_${sym}(ptr)) }`,
          ...bm.fields.map((f) => {
            const sEl = swiftElem(f.elemType);
            const fsym = sanitizeCIdent(f.name);
            return `    public var ${f.name}: UnsafeMutableBufferPointer<${sEl}> { UnsafeMutableBufferPointer(start: _buf_ptr_${sym}_${fsym}(ptr), count: count) }`;
          }),
          `    public func set(_ index: Int, _ row: ${bm.structName}) {`,
          ...bm.fields.map((f) => `        _buf_ptr_${sym}_${sanitizeCIdent(f.name)}(ptr)[index] = row.${f.name}`),
          `    }`,
          `    public func get(_ index: Int) -> ${bm.structName} {`,
          `        ${bm.structName}(${bm.fields.map((f) => `${f.name}: _buf_ptr_${sym}_${sanitizeCIdent(f.name)}(ptr)[index]`).join(", ")})`,
          `    }`,
          `}`,
          ``,
        );
        methodsOut.push(`    public var ${bm.name}: ${viewClass} { ${viewClass}(ptr) }`);
      }
    }
    for (const fn of exportedFns) {
      const sym = `${pfx}${sanitizeCIdent(fn.name)}`;
      const cParams = ["_ m: OpaquePointer", ...fn.params.map((p) => `_ ${p.name}: ${swiftTy(p.typeName)}`)].join(", ");
      const ret = swiftTy(fn.returnType);
      decls.push(`@_silgen_name("${sym}") private func _fn_${sanitizeCIdent(fn.name)}(${cParams}) -> ${ret}`);
      const mParams = fn.params.map((p) => `_ ${p.name}: ${swiftTy(p.typeName)}`).join(", ");
      const callArgs = ["ptr", ...fn.params.map((p) => p.name)].join(", ");
      methodsOut.push(`    public func ${fn.name}(${mParams}) -> ${ret} { _fn_${sanitizeCIdent(fn.name)}(${callArgs}) }`);
    }
    for (const vw of checked.program.views ?? []) {
      const sym = `${pfx}view_${sanitizeCIdent(vw.name)}`;
      const cParams = ["_ m: OpaquePointer", ...vw.params.map((p) => `_ ${p.name}: ${swiftTy(p.typeName)}`)].join(", ");
      const ret = swiftTy(vw.typeName);
      decls.push(`@_silgen_name("${sym}") private func _view_${sanitizeCIdent(vw.name)}(${cParams}) -> ${ret}`);
      const mParams = vw.params.map((p) => `_ ${p.name}: ${swiftTy(p.typeName)}`).join(", ");
      const callArgs = ["ptr", ...vw.params.map((p) => p.name)].join(", ");
      methodsOut.push(`    public func ${vw.name}(${mParams}) -> ${ret} { _view_${sanitizeCIdent(vw.name)}(${callArgs}) }`);
    }
    return [
      `// Auto-generated by \`verin bindgen --target native --lang swift\``,
      `import Foundation`,
      ``,
      ...decls,
      ``,
      ...structsOut,
      `public final class ${name} {`,
      `    private let ptr: OpaquePointer`,
      `    public init(fuelLimit: Int32 = 50_000_000, fastMode: Bool = true) {`,
      `        self.ptr = _verin_new(fuelLimit, fastMode ? 1 : 0)`,
      `        _verin_start(self.ptr)`,
      `    }`,
      `    deinit { _verin_free(ptr) }`,
      ...methodsOut,
      `}`,
      ``,
    ].join("\n");
  }

  if (options.lang === "cs" || options.lang === "csharp") {
    const csElem = (el?: string): string => {
      switch (el) {
        case "u8": case "bool": return "byte";
        case "i8": return "sbyte";
        case "u16": return "ushort";
        case "i16": return "short";
        case "u32": return "uint";
        case "i32": return "int";
        case "u64": return "ulong";
        case "i64": return "long";
        case "f32": return "float";
        default: return "double";
      }
    };
    const csTy = (t?: string): string => {
      const c = (t ?? "").trim();
      if (numTypes.has(c)) return "double";
      if (c === "bool") return "bool";
      return "ulong";
    };
    const dllName = options.libPath ?? `${sanitizeCIdent(options.name ?? "machine").toLowerCase()}.dll`;
    const pinvokes: string[] = [
      `    [DllImport(${JSON.stringify(dllName)}, EntryPoint = "${pfx}machine_new")] private static extern nint NativeNew(int fuel, byte fast);`,
      `    [DllImport(${JSON.stringify(dllName)}, EntryPoint = "${pfx}machine_start")] private static extern void NativeStart(nint m);`,
      `    [DllImport(${JSON.stringify(dllName)}, EntryPoint = "${pfx}machine_free")] private static extern void NativeFree(nint m);`,
    ];
    const structsOut: string[] = [];
    const seenSt = new Set<string>();
    const membersOut: string[] = [];
    for (const bm of exposedBuffers) {
      const sym = sanitizeCIdent(bm.name);
      const propName = pascalCaseIdent(bm.name);
      pinvokes.push(`    [DllImport(${JSON.stringify(dllName)}, EntryPoint = "${pfx}buf_len_${sym}")] private static extern int NativeBufLen_${sym}(nint m);`);
      if (bm.kind === "typed_array") {
        const cEl = csElem(bm.elemType);
        pinvokes.push(`    [DllImport(${JSON.stringify(dllName)}, EntryPoint = "${pfx}buf_ptr_${sym}")] private static extern ${cEl}* NativeBufPtr_${sym}(nint m);`);
        membersOut.push(`    public Span<${cEl}> ${propName} => new Span<${cEl}>(NativeBufPtr_${sym}(_ptr), NativeBufLen_${sym}(_ptr));`);
      } else if (bm.kind === "soa" && bm.structName && bm.fields) {
        if (!seenSt.has(bm.structName)) {
          seenSt.add(bm.structName);
          structsOut.push(
            `public readonly record struct ${bm.structName}(${bm.fields.map((f) => `${csElem(f.elemType)} ${pascalCaseIdent(f.name)}`).join(", ")});`,
            ``,
          );
        }
        for (const f of bm.fields) {
          const cEl = csElem(f.elemType);
          const fsym = sanitizeCIdent(f.name);
          pinvokes.push(`    [DllImport(${JSON.stringify(dllName)}, EntryPoint = "${pfx}buf_ptr_${sym}_${fsym}")] private static extern ${cEl}* NativeBufPtr_${sym}_${fsym}(nint m);`);
        }
        membersOut.push(
          `    public int ${propName}Length => NativeBufLen_${sym}(_ptr);`,
          ...bm.fields.map((f) => {
            const cEl = csElem(f.elemType);
            const fsym = sanitizeCIdent(f.name);
            return `    public Span<${cEl}> ${propName}_${pascalCaseIdent(f.name)} => new Span<${cEl}>(NativeBufPtr_${sym}_${fsym}(_ptr), NativeBufLen_${sym}(_ptr));`;
          }),
          `    public void Set${propName}(int index, ${bm.structName} row) {`,
          ...bm.fields.map((f) => `        NativeBufPtr_${sym}_${sanitizeCIdent(f.name)}(_ptr)[index] = row.${pascalCaseIdent(f.name)};`),
          `    }`,
          `    public ${bm.structName} Get${propName}(int index) => new ${bm.structName}(${bm.fields.map((f) => `NativeBufPtr_${sym}_${sanitizeCIdent(f.name)}(_ptr)[index]`).join(", ")});`,
        );
      }
    }
    for (const fn of exportedFns) {
      const sym = `${pfx}${sanitizeCIdent(fn.name)}`;
      const cParams = ["nint m", ...fn.params.map((p) => `${csTy(p.typeName)} ${p.name}`)].join(", ");
      const ret = csTy(fn.returnType);
      const mName = pascalCaseIdent(fn.name);
      pinvokes.push(`    [DllImport(${JSON.stringify(dllName)}, EntryPoint = "${sym}")] private static extern ${ret} NativeFn_${sanitizeCIdent(fn.name)}(${cParams});`);
      const pubParams = fn.params.map((p) => `${csTy(p.typeName)} ${p.name}`).join(", ");
      const callArgs = ["_ptr", ...fn.params.map((p) => p.name)].join(", ");
      membersOut.push(`    public ${ret} ${mName}(${pubParams}) => NativeFn_${sanitizeCIdent(fn.name)}(${callArgs});`);
    }
    for (const vw of checked.program.views ?? []) {
      const sym = `${pfx}view_${sanitizeCIdent(vw.name)}`;
      const cParams = ["nint m", ...vw.params.map((p) => `${csTy(p.typeName)} ${p.name}`)].join(", ");
      const ret = csTy(vw.typeName);
      const mName = pascalCaseIdent(vw.name);
      pinvokes.push(`    [DllImport(${JSON.stringify(dllName)}, EntryPoint = "${sym}")] private static extern ${ret} NativeView_${sanitizeCIdent(vw.name)}(${cParams});`);
      const pubParams = vw.params.map((p) => `${csTy(p.typeName)} ${p.name}`).join(", ");
      const callArgs = ["_ptr", ...vw.params.map((p) => p.name)].join(", ");
      membersOut.push(`    public ${ret} ${mName}(${pubParams}) => NativeView_${sanitizeCIdent(vw.name)}(${callArgs});`);
    }
    return [
      `// Auto-generated by \`verin bindgen --target native --lang cs\``,
      `using System;`,
      `using System.Runtime.InteropServices;`,
      ``,
      ...structsOut,
      `public sealed unsafe class ${name} : IDisposable {`,
      `    private nint _ptr;`,
      ...pinvokes,
      `    public ${name}(int fuelLimit = 50_000_000, bool fastMode = true) {`,
      `        _ptr = NativeNew(fuelLimit, (byte)(fastMode ? 1 : 0));`,
      `        NativeStart(_ptr);`,
      `    }`,
      ...membersOut,
      `    public void Dispose() {`,
      `        if (_ptr != 0) { NativeFree(_ptr); _ptr = 0; }`,
      `        GC.SuppressFinalize(this);`,
      `    }`,
      `    ~${name}() => Dispose();`,
      `}`,
      ``,
    ].join("\n");
  }

  if (options.lang === "python") {
    const seenPy = new Set<string>();
    const stateMap = ir.states.map((s) => `    ${s.id}: ${JSON.stringify(s.name)},`).join("\n");
    const eventConsts = ir.events
      .filter((e) => e.name !== "*" && !e.name.startsWith("__timer_"))
      .map((e) => `    ${uniqueConst(seenPy, `EVENT_${sanitizeCIdent(e.name).toUpperCase()}`)} = ${e.id}`)
      .join("\n");
    const viewConsts = ir.views
      .map((v) => `    ${uniqueConst(seenPy, `VIEW_${sanitizeCIdent(v.name).toUpperCase()}`)} = ${v.id}`)
      .join("\n");
    const pyBitsets = bitsets
      .map((bs) => {
        const rows = [
          `class ${bs.name}:`,
          `    NONE = 0`,
          ...bs.flags.map((f) => `    ${sanitizeCIdent(f.name).toUpperCase()} = ${f.mask >>> 0}`),
          `    ALL = ${bs.allMask >>> 0}`,
        ];
        return rows.join("\n");
      })
      .join("\n\n");
    const inputSetters = inputs
      .map(
        (inp) =>
          `        if ${JSON.stringify(inp.name)} in inputs:\n            self._lib.verin_machine_set_input_${sanitizeCIdent(inp.name)}(self._m, self._box(inputs[${JSON.stringify(inp.name)}]))`,
      )
      .join("\n");
    const inputArgtypes = inputs
      .map(
        (inp) =>
          `        self._lib.verin_machine_set_input_${sanitizeCIdent(inp.name)}.argtypes = [ctypes.c_void_p, ctypes.c_uint64]`,
      )
      .join("\n");

    return `# Auto-generated by \`verin bindgen --target native --lang python\`
import ctypes
import json
import struct
from pathlib import Path

VERIN_NULL = 0xFFF8000000000000
VERIN_FALSE = 0xFFF9000000000000
VERIN_TRUE = 0xFFF9000000000001
${pyBitsets ? "\n\n" + pyBitsets : ""}


class ${name}Machine:
    STATES = {
${stateMap}
    }
${eventConsts ? "\n" + eventConsts : ""}
${viewConsts ? "\n" + viewConsts : ""}

    def __init__(self, inputs=None, lib_path=${JSON.stringify(libPath)}, fuel_limit=1_000_000, fast_mode=True):
        self._lib = ctypes.CDLL(str(Path(lib_path)))
        self._lib.verin_machine_new.argtypes = [ctypes.c_int32, ctypes.c_uint8]
        self._lib.verin_machine_new.restype = ctypes.c_void_p
        self._lib.verin_machine_start.argtypes = [ctypes.c_void_p]
        self._lib.verin_machine_free.argtypes = [ctypes.c_void_p]
        self._lib.verin_machine_step_fast.argtypes = [
            ctypes.c_void_p, ctypes.c_int32, ctypes.POINTER(ctypes.c_uint64), ctypes.c_int32
        ]
        self._lib.verin_machine_step_fast.restype = ctypes.c_int32
        self._lib.verin_machine_eval_view.argtypes = [
            ctypes.c_void_p, ctypes.c_int32, ctypes.POINTER(ctypes.c_uint64), ctypes.c_int32
        ]
        self._lib.verin_machine_eval_view.restype = ctypes.c_uint64
        self._lib.verin_rt_reset_step.argtypes = [ctypes.c_void_p]
        self._lib.verin_str_lit.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
        self._lib.verin_str_lit.restype = ctypes.c_uint64
        self._lib.verin_promote.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
        self._lib.verin_promote.restype = ctypes.c_uint64
        self._lib.verin_release_val.argtypes = [ctypes.c_uint64]
        self._lib.verin_release_val.restype = None
        self._lib.verin_box_f64.argtypes = [ctypes.c_double]
        self._lib.verin_box_f64.restype = ctypes.c_uint64
        self._lib.verin_json_encode.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
        self._lib.verin_json_encode.restype = ctypes.c_uint64
${inputArgtypes}

        self._m = self._lib.verin_machine_new(fuel_limit, 1 if fast_mode else 0)
        self._closed = False
        if inputs:
${inputSetters || "            pass"}
        self._lib.verin_machine_start(self._m)

    def _box(self, val, promote=False):
        if val is None:
            return VERIN_NULL
        if isinstance(val, bool):
            return VERIN_TRUE if val else VERIN_FALSE
        if isinstance(val, (int, float)):
            return self._lib.verin_box_f64(float(val))
        if isinstance(val, str):
            b = val.encode("utf-8")
            sv = self._lib.verin_str_lit(self._m, b, len(b))
            return self._lib.verin_promote(self._m, sv) if promote else sv
        raise TypeError(f"Unsupported argument type: {type(val)}")

    def _decode(self, val):
        jval = self._lib.verin_json_encode(self._m, val)
        # VerinStr layout: { uint32 rc, uint32 len, uint32 flags, uint32 hash, const char* ptr }
        ptr = jval & 0x0000FFFFFFFFFFFF
        raw_len = ctypes.c_uint32.from_address(ptr + 4).value
        str_ptr = ctypes.c_void_p.from_address(ptr + 16).value
        raw = ctypes.string_at(str_ptr, raw_len).decode("utf-8")
        return json.loads(raw)

    @property
    def state_id(self):
        return ctypes.c_int32.from_address(self._m).value

    @property
    def state(self):
        return self.STATES.get(self.state_id, str(self.state_id))

    def step(self, event_id, *args):
        n = len(args)
        if n == 0:
            return self._lib.verin_machine_step_fast(self._m, event_id, None, 0) == 1
        # Promote string args before verin_machine_step_fast resets the step arena, then release.
        boxed = []
        promoted = []
        for a in args:
            v = self._box(a, promote=True)
            boxed.append(v)
            if isinstance(a, str):
                promoted.append(v)
        arr = (ctypes.c_uint64 * n)(*boxed)
        try:
            return self._lib.verin_machine_step_fast(self._m, event_id, arr, n) == 1
        finally:
            for pv in promoted:
                self._lib.verin_release_val(pv)

    def view(self, view_id, *args):
        self._lib.verin_rt_reset_step(self._m)
        n = len(args)
        if n == 0:
            val = self._lib.verin_machine_eval_view(self._m, view_id, None, 0)
        else:
            arr = (ctypes.c_uint64 * n)(*(self._box(a) for a in args))
            val = self._lib.verin_machine_eval_view(self._m, view_id, arr, n)
        return self._decode(val)

    def close(self):
        if not self._closed and self._m:
            self._lib.verin_machine_free(self._m)
            self._m = None
            self._closed = True

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        self.close()

    def __del__(self):
        self.close()
`;
  }

  if (options.lang === "go") {
    const pkg = sanitizeCIdent(options.name ?? "machine").toLowerCase();
    const seenGo = new Set<string>();
    const stConsts = ir.states
      .map((s) => `\t${uniqueConst(seenGo, `State${pascalCaseIdent(s.name)}`)} int32 = ${s.id}`)
      .join("\n");
    const evConsts = ir.events
      .filter((e) => e.name !== "*" && !e.name.startsWith("__timer_"))
      .map((e) => `\t${uniqueConst(seenGo, `Event${pascalCaseIdent(e.name)}`)} int32 = ${e.id}`)
      .join("\n");
    const vwConsts = ir.views
      .map((v) => `\t${uniqueConst(seenGo, `View${pascalCaseIdent(v.name)}`)} int32 = ${v.id}`)
      .join("\n");
    const bsConsts = bitsets
      .flatMap((bs) => {
        const prefix = `Bitset${pascalCaseIdent(bs.name)}`;
        return [
          `\t${uniqueConst(seenGo, `${prefix}None`)} uint32 = 0`,
          ...bs.flags.map((f) => `\t${uniqueConst(seenGo, `${prefix}${pascalCaseIdent(f.name)}`)} uint32 = ${f.mask >>> 0}`),
          `\t${uniqueConst(seenGo, `${prefix}All`)} uint32 = ${bs.allMask >>> 0}`,
        ];
      })
      .join("\n");
    const constGroups = [stConsts, evConsts, vwConsts, bsConsts].filter(Boolean).join("\n");
    return `// Auto-generated by \`verin bindgen --target native --lang go\`
package ${pkg}

/*
#cgo LDFLAGS: -L. -l${pkg} -lm
#include "${headerFile}"
*/
import "C"
import "unsafe"

const (
${constGroups}
)

type ${name} struct {
	m *C.VerinMachine
}

func New(fuelLimit int32, fastMode bool) *${name} {
	fm := C.uint8_t(0)
	if fastMode {
		fm = 1
	}
	m := C.verin_machine_new(C.int32_t(fuelLimit), fm)
	C.verin_machine_start(m)
	return &${name}{m: m}
}

func (x *${name}) StateID() int32 {
	return int32((*C.VerinRtHeader)(unsafe.Pointer(x.m)).state_id)
}

func (x *${name}) StepFast(eventID int32, args ...C.VerinVal) bool {
	if len(args) == 0 {
		return C.verin_machine_step_fast(x.m, C.int32_t(eventID), nil, 0) != 0
	}
	return C.verin_machine_step_fast(x.m, C.int32_t(eventID), (*C.VerinVal)(unsafe.Pointer(&args[0])), C.int32_t(len(args))) != 0
}

func (x *${name}) EvalView(viewID int32, args ...C.VerinVal) C.VerinVal {
	C.verin_rt_reset_step((*C.VerinRtHeader)(unsafe.Pointer(x.m)))
	if len(args) == 0 {
		return C.verin_machine_eval_view(x.m, C.int32_t(viewID), nil, 0)
	}
	return C.verin_machine_eval_view(x.m, C.int32_t(viewID), (*C.VerinVal)(unsafe.Pointer(&args[0])), C.int32_t(len(args)))
}

func (x *${name}) Close() {
	if x.m != nil {
		C.verin_machine_free(x.m)
		x.m = nil
	}
}
`;
  }

  if (options.lang === "rust") {
    const pfx = normalizeSymbolPrefix(options.symbolPrefix);
    const seenRs = new Set<string>();
    const stConsts = ir.states
      .map((s) => `pub const ${uniqueConst(seenRs, `STATE_${sanitizeCIdent(s.name).toUpperCase()}`)}: i32 = ${s.id};`)
      .join("\n");
    const evConsts = ir.events
      .filter((e) => e.name !== "*" && !e.name.startsWith("__timer_"))
      .map((e) => `pub const ${uniqueConst(seenRs, `EVENT_${sanitizeCIdent(e.name).toUpperCase()}`)}: i32 = ${e.id};`)
      .join("\n");
    const vwConsts = ir.views
      .map((v) => `pub const ${uniqueConst(seenRs, `VIEW_${sanitizeCIdent(v.name).toUpperCase()}`)}: i32 = ${v.id};`)
      .join("\n");
    const rsBitsets = bitsets
      .map((bs) => {
        const modName = snakeCaseIdent(bs.name);
        const rows = [
          `pub mod ${modName} {`,
          `    pub const NONE: u32 = 0;`,
          ...bs.flags.map((f) => `    pub const ${sanitizeCIdent(f.name).toUpperCase()}: u32 = ${f.mask >>> 0};`),
          `    pub const ALL: u32 = ${bs.allMask >>> 0};`,
          `}`,
        ];
        return rows.join("\n");
      })
      .join("\n\n");

    const scalarNumTypes = new Set(["int", "float", "num", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64"]);
    const enumAndBitsetNames = new Set([
      ...(checked.program.enums ?? []).map((e) => e.name),
      ...bitsets.map((b) => b.name),
    ]);
    const structNames = new Set((checked.program.structs ?? []).map((s) => s.name));
    const rsTy = (t?: string): "f64" | "bool" | "VerinVal" | null => {
      if (!t) return "VerinVal";
      const c = t.trim();
      if (scalarNumTypes.has(c) || enumAndBitsetNames.has(c)) return "f64";
      if (c === "bool") return "bool";
      if (structNames.has(c)) return null; // scalar struct uses out-param; use eval_view
      return "VerinVal";
    };

    const directViews = (checked.program.views ?? [])
      .map((vw) => {
        const ret = rsTy(vw.typeName);
        if (!ret) return null;
        const cSym = `${pfx}view_${sanitizeCIdent(vw.name)}`;
        const fnName = `view_${snakeCaseIdent(vw.name)}`;
        const params = vw.params.map((p, i) => ({
          name: `p_${snakeCaseIdent(p.name) || `arg${i}`}`,
          ty: rsTy(p.typeName) ?? "VerinVal",
        }));
        return { cSym, fnName, ret, params };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const hostFns = checked.program.hostFns ?? [];
    const rsHostStruct = hostFns.length > 0
      ? [
          `#[repr(C)]`,
          `pub struct ${name}HostFns {`,
          ...hostFns.map((hf) => {
            const pTys = ["*mut c_void", ...hf.params.map((p) => rsTy(p.typeName) ?? "VerinVal")].join(", ");
            const rTy = rsTy(hf.returnType) ?? "VerinVal";
            return `    pub ${snakeCaseIdent(hf.name)}: Option<unsafe extern "C" fn(${pTys}) -> ${rTy}>,`;
          }),
          `}`,
        ].join("\n")
      : "";

    if (options.dlopen) {
      const fnFields = directViews
        .map((v) => {
          const pTys = ["*mut c_void", ...v.params.map((p) => p.ty)].join(", ");
          return `    ${v.fnName}: unsafe extern "C" fn(${pTys}) -> ${v.ret},`;
        })
        .join("\n");
      const fnLoads = directViews
        .map((v) => `            ${v.fnName}: load_sym(handle, "${v.cSym}\\0")?,`)
        .join("\n");
      const viewMethods = directViews
        .map((v) => {
          const sig = v.params.map((p) => `${p.name}: ${p.ty}`).join(", ");
          const callArgs = ["self.ptr", ...v.params.map((p) => p.name)].join(", ");
          return `    pub fn ${v.fnName}(&mut self${sig ? ", " + sig : ""}) -> ${v.ret} {\n        unsafe { (self.lib.${v.fnName})(${callArgs}) }\n    }`;
        })
        .join("\n\n");

      return `// Auto-generated by \`verin bindgen --target native --lang rust --dlopen --prefix ${pfx}\`
use core::ffi::{c_char, c_int, c_void};
use std::ffi::CString;
use std::sync::Arc;

pub type VerinVal = u64;
pub const VERIN_NULL: VerinVal = 0xFFF8_0000_0000_0000;
pub const VERIN_FALSE: VerinVal = 0xFFF9_0000_0000_0000;
pub const VERIN_TRUE: VerinVal = 0xFFF9_0000_0000_0001;

${stConsts}
${evConsts}
${vwConsts}${rsBitsets ? "\n\n" + rsBitsets : ""}${rsHostStruct ? "\n\n" + rsHostStruct : ""}

#[cfg(target_os = "macos")]
const RTLD_NOW_LOCAL: c_int = 0x2 | 0x4;
#[cfg(not(target_os = "macos"))]
const RTLD_NOW_LOCAL: c_int = 0x2; // RTLD_NOW | RTLD_LOCAL (0)

extern "C" {
    fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    fn dlclose(handle: *mut c_void) -> c_int;
}

unsafe fn load_sym<T: Copy>(handle: *mut c_void, name_nul: &str) -> Result<T, String> {
    let p = dlsym(handle, name_nul.as_ptr() as *const c_char);
    if p.is_null() {
        return Err(format!("missing symbol {}", name_nul.trim_end_matches('\\0')));
    }
    Ok(core::mem::transmute_copy(&p))
}

pub struct ${name}Lib {
    handle: *mut c_void,
    machine_new: unsafe extern "C" fn(i32, u8) -> *mut c_void,
    machine_start: unsafe extern "C" fn(*mut c_void),
    machine_step_fast: unsafe extern "C" fn(*mut c_void, i32, *const VerinVal, i32) -> i32,
    machine_step_raw: unsafe extern "C" fn(*mut c_void, i32, *const VerinVal, i32) -> i32,
    machine_eval_view: unsafe extern "C" fn(*mut c_void, i32, *const VerinVal, i32) -> VerinVal,
    machine_check_invariants: unsafe extern "C" fn(*mut c_void) -> i32,
    machine_save: unsafe extern "C" fn(*mut c_void, *mut u8, usize, *mut usize) -> i32,
    machine_restore: unsafe extern "C" fn(*mut c_void, *const u8, usize) -> i32,
    machine_clone: unsafe extern "C" fn(*const c_void) -> *mut c_void,
    machine_emit_count: unsafe extern "C" fn(*const c_void) -> u32,
    machine_emit_json: unsafe extern "C" fn(*mut c_void, *mut u8, usize, *mut usize) -> i32,
    machine_clear_emits: unsafe extern "C" fn(*mut c_void),
    machine_set_inputs_json: unsafe extern "C" fn(*mut c_void, *const u8, usize) -> i32,
    machine_state_id: unsafe extern "C" fn(*const c_void) -> i32,
    machine_is_done: unsafe extern "C" fn(*const c_void) -> u8,
    machine_free: unsafe extern "C" fn(*mut c_void),
    rt_reset_step: unsafe extern "C" fn(*mut c_void),${hostFns.length > 0 ? `\n    machine_set_host_fns: unsafe extern "C" fn(*mut c_void, *const ${name}HostFns, *mut c_void),` : ""}
${fnFields}
}

unsafe impl Send for ${name}Lib {}
unsafe impl Sync for ${name}Lib {}

impl ${name}Lib {
    pub fn load(path: &str) -> Result<Arc<Self>, String> {
        let cpath = CString::new(path).map_err(|e| e.to_string())?;
        unsafe {
            let handle = dlopen(cpath.as_ptr(), RTLD_NOW_LOCAL);
            if handle.is_null() {
                return Err(format!("dlopen failed for {}", path));
            }
            Ok(Arc::new(Self {
                handle,
                machine_new: load_sym(handle, "${pfx}machine_new\\0")?,
                machine_start: load_sym(handle, "${pfx}machine_start\\0")?,
                machine_step_fast: load_sym(handle, "${pfx}machine_step_fast\\0")?,
                machine_step_raw: load_sym(handle, "${pfx}machine_step_raw\\0")?,
                machine_eval_view: load_sym(handle, "${pfx}machine_eval_view\\0")?,
                machine_check_invariants: load_sym(handle, "${pfx}machine_check_invariants\\0")?,
                machine_save: load_sym(handle, "${pfx}machine_save\\0")?,
                machine_restore: load_sym(handle, "${pfx}machine_restore\\0")?,
                machine_clone: load_sym(handle, "${pfx}machine_clone\\0")?,
                machine_emit_count: load_sym(handle, "${pfx}machine_emit_count\\0")?,
                machine_emit_json: load_sym(handle, "${pfx}machine_emit_json\\0")?,
                machine_clear_emits: load_sym(handle, "${pfx}machine_clear_emits\\0")?,
                machine_set_inputs_json: load_sym(handle, "${pfx}machine_set_inputs_json\\0")?,
                machine_state_id: load_sym(handle, "${pfx}machine_state_id\\0")?,
                machine_is_done: load_sym(handle, "${pfx}machine_is_done\\0")?,
                machine_free: load_sym(handle, "${pfx}machine_free\\0")?,
                rt_reset_step: load_sym(handle, "verin_rt_reset_step\\0")?,${hostFns.length > 0 ? `\n                machine_set_host_fns: load_sym(handle, "${pfx}machine_set_host_fns\\0")?,` : ""}
${fnLoads}
            }))
        }
    }

    pub fn spawn(self: &Arc<Self>, fuel_limit: i32, fast_mode: bool) -> ${name} {
        unsafe {
            let ptr = (self.machine_new)(fuel_limit, if fast_mode { 1 } else { 0 });
            (self.machine_start)(ptr);
            ${name} { lib: Arc::clone(self), ptr }
        }
    }
}

impl Drop for ${name}Lib {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe { dlclose(self.handle); }
        }
    }
}

pub struct ${name} {
    lib: Arc<${name}Lib>,
    ptr: *mut c_void,
}

unsafe impl Send for ${name} {}

impl ${name} {
    pub fn box_f64(d: f64) -> VerinVal { d.to_bits() }
    pub fn unbox_f64(v: VerinVal) -> f64 { f64::from_bits(v) }
    pub fn state_id(&self) -> i32 { unsafe { (self.lib.machine_state_id)(self.ptr) } }
    pub fn is_done(&self) -> bool { unsafe { (self.lib.machine_is_done)(self.ptr) != 0 } }

    pub fn set_inputs_json(&mut self, json: &str) -> Result<i32, i32> {
        let rc = unsafe { (self.lib.machine_set_inputs_json)(self.ptr, json.as_ptr(), json.len()) };
        if rc < 0 { Err(rc) } else { Ok(rc) }
    }

    pub fn step_fast(&mut self, event_id: i32, args: &[VerinVal]) -> bool {
        unsafe { (self.lib.machine_step_fast)(self.ptr, event_id, args.as_ptr(), args.len() as i32) != 0 }
    }

    pub fn step_raw(&mut self, event_id: i32, args: &[VerinVal]) -> bool {
        unsafe { (self.lib.machine_step_raw)(self.ptr, event_id, args.as_ptr(), args.len() as i32) != 0 }
    }

    pub fn check_invariants(&mut self) -> Result<(), i32> {
        let rc = unsafe { (self.lib.machine_check_invariants)(self.ptr) };
        if rc < 0 { Err(rc) } else { Ok(()) }
    }

    pub fn eval_view(&mut self, view_id: i32, args: &[VerinVal]) -> VerinVal {
        unsafe {
            (self.lib.rt_reset_step)(self.ptr);
            (self.lib.machine_eval_view)(self.ptr, view_id, args.as_ptr(), args.len() as i32)
        }
    }

    pub fn save(&mut self) -> Result<Vec<u8>, i32> {
        let mut need: usize = 0;
        let rc0 = unsafe { (self.lib.machine_save)(self.ptr, core::ptr::null_mut(), 0, &mut need) };
        if rc0 != 0 && rc0 != -5 { return Err(rc0); }
        let mut buf = vec![0u8; need];
        let mut written: usize = 0;
        let rc = unsafe { (self.lib.machine_save)(self.ptr, buf.as_mut_ptr(), buf.len(), &mut written) };
        if rc != 0 { return Err(rc); }
        buf.truncate(written);
        Ok(buf)
    }

    pub fn restore(&mut self, data: &[u8]) -> Result<bool, i32> {
        let rc = unsafe { (self.lib.machine_restore)(self.ptr, data.as_ptr(), data.len()) };
        if rc < 0 { Err(rc) } else { Ok(rc == 1) }
    }

    pub fn clone_machine(&self) -> Option<Self> {
        let ptr = unsafe { (self.lib.machine_clone)(self.ptr) };
        if ptr.is_null() { None } else { Some(Self { lib: Arc::clone(&self.lib), ptr }) }
    }

    pub fn emit_count(&self) -> u32 {
        unsafe { (self.lib.machine_emit_count)(self.ptr) }
    }

    pub fn emit_json(&mut self) -> Result<String, i32> {
        let mut need: usize = 0;
        let rc0 = unsafe { (self.lib.machine_emit_json)(self.ptr, core::ptr::null_mut(), 0, &mut need) };
        if rc0 != 0 && rc0 != -5 { return Err(rc0); }
        let mut buf = vec![0u8; need];
        let mut written: usize = 0;
        let rc = unsafe { (self.lib.machine_emit_json)(self.ptr, buf.as_mut_ptr(), buf.len(), &mut written) };
        if rc != 0 { return Err(rc); }
        buf.truncate(written);
        String::from_utf8(buf).map_err(|_| -1)
    }

    pub fn clear_emits(&mut self) {
        unsafe { (self.lib.machine_clear_emits)(self.ptr); }
    }${hostFns.length > 0 ? `\n\n    pub fn set_host_fns(&mut self, fns: *const ${name}HostFns, user_data: *mut c_void) {\n        unsafe { (self.lib.machine_set_host_fns)(self.ptr, fns, user_data); }\n    }` : ""}
${viewMethods ? "\n" + viewMethods : ""}
}

impl Drop for ${name} {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe { (self.lib.machine_free)(self.ptr); }
            self.ptr = core::ptr::null_mut();
        }
    }
}
`;
    }

    const externViews = directViews
      .map((v) => {
        const pList = ["m: *mut c_void", ...v.params.map((p) => `${p.name}: ${p.ty}`)].join(", ");
        return `    fn ${v.cSym}(${pList}) -> ${v.ret};`;
      })
      .join("\n");
    const viewMethods = directViews
      .map((v) => {
        const sig = v.params.map((p) => `${p.name}: ${p.ty}`).join(", ");
        const callArgs = ["self.ptr", ...v.params.map((p) => p.name)].join(", ");
        return `    pub fn ${v.fnName}(&mut self${sig ? ", " + sig : ""}) -> ${v.ret} {\n        unsafe { ${v.cSym}(${callArgs}) }\n    }`;
      })
      .join("\n\n");

    const linkAttr = options.libPath
      ? `#[link(name = "${options.libPath.replace(/^.*[/\\]/, "").replace(/^lib/, "").replace(/\.(?:a|so|dylib|dll)$/, "")}")]\n`
      : "";

    return `// Auto-generated by \`verin bindgen --target native --lang rust --prefix ${pfx}\`
use core::ffi::c_void;

pub type VerinVal = u64;
pub const VERIN_NULL: VerinVal = 0xFFF8_0000_0000_0000;
pub const VERIN_FALSE: VerinVal = 0xFFF9_0000_0000_0000;
pub const VERIN_TRUE: VerinVal = 0xFFF9_0000_0000_0001;

${stConsts}
${evConsts}
${vwConsts}${rsBitsets ? "\n\n" + rsBitsets : ""}${rsHostStruct ? "\n\n" + rsHostStruct : ""}

${linkAttr}extern "C" {
    fn ${pfx}machine_new(fuel_limit: i32, fast_mode: u8) -> *mut c_void;
    fn ${pfx}machine_start(m: *mut c_void);
    fn ${pfx}machine_step_fast(m: *mut c_void, event_id: i32, args: *const VerinVal, argc: i32) -> i32;
    fn ${pfx}machine_step_raw(m: *mut c_void, event_id: i32, args: *const VerinVal, argc: i32) -> i32;
    fn ${pfx}machine_eval_view(m: *mut c_void, view_id: i32, args: *const VerinVal, argc: i32) -> VerinVal;
    fn ${pfx}machine_check_invariants(m: *mut c_void) -> i32;
    fn ${pfx}machine_save(m: *mut c_void, out_buf: *mut u8, cap: usize, out_len: *mut usize) -> i32;
    fn ${pfx}machine_restore(m: *mut c_void, buf: *const u8, len: usize) -> i32;
    fn ${pfx}machine_clone(m: *const c_void) -> *mut c_void;
    fn ${pfx}machine_emit_count(m: *const c_void) -> u32;
    fn ${pfx}machine_emit_json(m: *mut c_void, out_buf: *mut u8, cap: usize, out_len: *mut usize) -> i32;
    fn ${pfx}machine_clear_emits(m: *mut c_void);
    fn ${pfx}machine_set_inputs_json(m: *mut c_void, buf: *const u8, len: usize) -> i32;
    fn ${pfx}machine_state_id(m: *const c_void) -> i32;
    fn ${pfx}machine_is_done(m: *const c_void) -> u8;
    fn ${pfx}machine_free(m: *mut c_void);
    fn verin_rt_reset_step(m: *mut c_void);
    fn verin_box_f64(d: f64) -> VerinVal;
    fn verin_unbox_f64(v: VerinVal) -> f64;${hostFns.length > 0 ? `\n    fn ${pfx}machine_set_host_fns(m: *mut c_void, fns: *const ${name}HostFns, user_data: *mut c_void);` : ""}
${externViews}
}

pub struct ${name} {
    ptr: *mut c_void,
}

unsafe impl Send for ${name} {}

impl ${name} {
    pub fn new(fuel_limit: i32, fast_mode: bool) -> Self {
        unsafe {
            let ptr = ${pfx}machine_new(fuel_limit, if fast_mode { 1 } else { 0 });
            ${pfx}machine_start(ptr);
            Self { ptr }
        }
    }

    pub fn new_with_inputs_json(fuel_limit: i32, fast_mode: bool, inputs_json: &str) -> Result<Self, i32> {
        unsafe {
            let ptr = ${pfx}machine_new(fuel_limit, if fast_mode { 1 } else { 0 });
            let rc = ${pfx}machine_set_inputs_json(ptr, inputs_json.as_ptr(), inputs_json.len());
            if rc < 0 {
                ${pfx}machine_free(ptr);
                return Err(rc);
            }
            ${pfx}machine_start(ptr);
            Ok(Self { ptr })
        }
    }

    pub fn box_f64(d: f64) -> VerinVal { unsafe { verin_box_f64(d) } }
    pub fn unbox_f64(v: VerinVal) -> f64 { unsafe { verin_unbox_f64(v) } }
    pub fn state_id(&self) -> i32 { unsafe { ${pfx}machine_state_id(self.ptr) } }
    pub fn is_done(&self) -> bool { unsafe { ${pfx}machine_is_done(self.ptr) != 0 } }${hostFns.length > 0 ? `\n\n    pub fn set_host_fns(&mut self, fns: *const ${name}HostFns, user_data: *mut c_void) {\n        unsafe { ${pfx}machine_set_host_fns(self.ptr, fns, user_data); }\n    }` : ""}

    pub fn step_fast(&mut self, event_id: i32, args: &[VerinVal]) -> bool {
        unsafe { ${pfx}machine_step_fast(self.ptr, event_id, args.as_ptr(), args.len() as i32) != 0 }
    }

    pub fn step_raw(&mut self, event_id: i32, args: &[VerinVal]) -> bool {
        unsafe { ${pfx}machine_step_raw(self.ptr, event_id, args.as_ptr(), args.len() as i32) != 0 }
    }

    pub fn check_invariants(&mut self) -> Result<(), i32> {
        let rc = unsafe { ${pfx}machine_check_invariants(self.ptr) };
        if rc < 0 { Err(rc) } else { Ok(()) }
    }

    pub fn eval_view(&mut self, view_id: i32, args: &[VerinVal]) -> VerinVal {
        unsafe {
            verin_rt_reset_step(self.ptr);
            ${pfx}machine_eval_view(self.ptr, view_id, args.as_ptr(), args.len() as i32)
        }
    }

    pub fn save(&mut self) -> Result<Vec<u8>, i32> {
        let mut need: usize = 0;
        let rc0 = unsafe { ${pfx}machine_save(self.ptr, core::ptr::null_mut(), 0, &mut need) };
        if rc0 != 0 && rc0 != -5 { return Err(rc0); }
        let mut buf = vec![0u8; need];
        let mut written: usize = 0;
        let rc = unsafe { ${pfx}machine_save(self.ptr, buf.as_mut_ptr(), buf.len(), &mut written) };
        if rc != 0 { return Err(rc); }
        buf.truncate(written);
        Ok(buf)
    }

    pub fn restore(&mut self, data: &[u8]) -> Result<bool, i32> {
        let rc = unsafe { ${pfx}machine_restore(self.ptr, data.as_ptr(), data.len()) };
        if rc < 0 { Err(rc) } else { Ok(rc == 1) }
    }

    pub fn clone_machine(&self) -> Option<Self> {
        let ptr = unsafe { ${pfx}machine_clone(self.ptr) };
        if ptr.is_null() { None } else { Some(Self { ptr }) }
    }

    pub fn emit_count(&self) -> u32 {
        unsafe { ${pfx}machine_emit_count(self.ptr) }
    }

    pub fn emit_json(&mut self) -> Result<String, i32> {
        let mut need: usize = 0;
        let rc0 = unsafe { ${pfx}machine_emit_json(self.ptr, core::ptr::null_mut(), 0, &mut need) };
        if rc0 != 0 && rc0 != -5 { return Err(rc0); }
        let mut buf = vec![0u8; need];
        let mut written: usize = 0;
        let rc = unsafe { ${pfx}machine_emit_json(self.ptr, buf.as_mut_ptr(), buf.len(), &mut written) };
        if rc != 0 { return Err(rc); }
        buf.truncate(written);
        String::from_utf8(buf).map_err(|_| -1)
    }

    pub fn clear_emits(&mut self) {
        unsafe { ${pfx}machine_clear_emits(self.ptr); }
    }
${viewMethods ? "\n" + viewMethods : ""}
}

impl Drop for ${name} {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe { ${pfx}machine_free(self.ptr); }
            self.ptr = core::ptr::null_mut();
        }
    }
}
`;
  }

  // Default: Node.js N-API C addon source
  return `/* Auto-generated by \`verin bindgen --target native --lang node\` */
#include <node_api.h>
#include <stdlib.h>
#include "${headerFile}"

static void finalize_machine(napi_env env, void* data, void* hint) {
  (void)env; (void)hint;
  if (data) verin_machine_free((VerinMachine*)data);
}

static napi_value js_create(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  int32_t fuel = 1000000;
  bool fast = true;
  if (argc >= 1) napi_get_value_int32(env, argv[0], &fuel);
  if (argc >= 2) napi_get_value_bool(env, argv[1], &fast);
  VerinMachine* m = verin_machine_new(fuel, fast ? 1 : 0);
  verin_machine_start(m);
  napi_value ext;
  napi_create_external(env, m, finalize_machine, NULL, &ext);
  return ext;
}

static napi_value js_step_fast(napi_env env, napi_callback_info info) {
  size_t argc = 10;
  napi_value argv[10];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) {
    napi_value f;
    napi_get_boolean(env, false, &f);
    return f;
  }
  VerinMachine* m = NULL;
  int32_t ev_id = 0;
  napi_get_value_external(env, argv[0], (void**)&m);
  napi_get_value_int32(env, argv[1], &ev_id);
  VerinVal sargs[8];
  VerinVal promoted[8];
  int32_t npromoted = 0;
  int32_t n = (int32_t)(argc > 2 ? argc - 2 : 0);
  if (n > 8) n = 8;
  for (int32_t i = 0; i < n; i++) {
    napi_valuetype vt;
    napi_typeof(env, argv[i + 2], &vt);
    if (vt == napi_number) {
      double d;
      napi_get_value_double(env, argv[i + 2], &d);
      sargs[i] = verin_box_f64(d);
    } else if (vt == napi_boolean) {
      bool b;
      napi_get_value_bool(env, argv[i + 2], &b);
      sargs[i] = b ? VERIN_TRUE : VERIN_FALSE;
    } else if (vt == napi_string) {
      size_t slen = 0;
      napi_get_value_string_utf8(env, argv[i + 2], NULL, 0, &slen);
      char* tmp = (char*)malloc(slen + 1);
      if (tmp) {
        napi_get_value_string_utf8(env, argv[i + 2], tmp, slen + 1, &slen);
        /* Promote before verin_machine_step_fast resets the step arena, then release. */
        VerinVal pv = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, tmp, (uint32_t)slen));
        free(tmp);
        sargs[i] = pv;
        promoted[npromoted++] = pv;
      } else {
        sargs[i] = VERIN_NULL;
      }
    } else {
      sargs[i] = VERIN_NULL;
    }
  }
  int32_t ok = verin_machine_step_fast(m, ev_id, n > 0 ? sargs : NULL, n);
  for (int32_t j = 0; j < npromoted; j++) verin_release_val(promoted[j]);
  napi_value res;
  napi_get_boolean(env, ok != 0, &res);
  return res;
}

static napi_value js_state_id(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  VerinMachine* m = NULL;
  if (argc >= 1) napi_get_value_external(env, argv[0], (void**)&m);
  int32_t sid = m ? ((VerinRtHeader*)m)->state_id : -1;
  napi_value res;
  napi_create_int32(env, sid, &res);
  return res;
}

static napi_value init_addon(napi_env env, napi_value exports) {
  napi_value fn_create, fn_step, fn_state_id;
  napi_create_function(env, "create", NAPI_AUTO_LENGTH, js_create, NULL, &fn_create);
  napi_create_function(env, "stepFast", NAPI_AUTO_LENGTH, js_step_fast, NULL, &fn_step);
  napi_create_function(env, "stateId", NAPI_AUTO_LENGTH, js_state_id, NULL, &fn_state_id);
  napi_set_named_property(env, exports, "create", fn_create);
  napi_set_named_property(env, exports, "stepFast", fn_step);
  napi_set_named_property(env, exports, "stateId", fn_state_id);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init_addon)
`;
}
