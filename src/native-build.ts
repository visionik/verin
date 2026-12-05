import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, type CheckedProgram } from "./checker.ts";
import { emitGpuDescriptors } from "./gpu.ts";
import { buildIr } from "./ir.ts";
import { emitCHeader, emitLlvm, isOptBetEnabled, normalizeSymbolPrefix, type EmitLlvmOptions } from "./llvm-emit.ts";

interface NativeTargetAttrs {
  dataLayout: string;
  triple: string;
  targetCpu: string;
  targetFeatures: string;
}

const nativeTargetAttrCache = new Map<string, NativeTargetAttrs | null>();

function probeNativeTargetAttrs(clangPath: string, marchNative: boolean): NativeTargetAttrs | null {
  const key = `${clangPath}|${marchNative ? "native" : "generic"}`;
  if (nativeTargetAttrCache.has(key)) return nativeTargetAttrCache.get(key) ?? null;
  try {
    const args = ["-O3", ...(marchNative ? ["-march=native"] : []), "-S", "-emit-llvm", "-x", "c", "-", "-o", "-"];
    const ir = execFileSync(clangPath, args, { input: "int verin_probe_fn(int x){return x+1;}\n", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    const dataLayout = ir.match(/^target datalayout = "[^"]+"$/m)?.[0] ?? "";
    const triple = ir.match(/^target triple = "[^"]+"$/m)?.[0] ?? "";
    const targetCpu = ir.match(/"target-cpu"="[^"]*"/)?.[0] ?? "";
    const targetFeatures = ir.match(/"target-features"="[^"]*"/)?.[0] ?? "";
    if (!targetCpu && !targetFeatures) {
      nativeTargetAttrCache.set(key, null);
      return null;
    }
    const attrs: NativeTargetAttrs = { dataLayout, triple, targetCpu, targetFeatures };
    nativeTargetAttrCache.set(key, attrs);
    return attrs;
  } catch {
    nativeTargetAttrCache.set(key, null);
    return null;
  }
}

function stampNativeTargetAttrs(ll: string, attrs: NativeTargetAttrs): string {
  let out = ll;
  const headerLines = [attrs.dataLayout, attrs.triple].filter(Boolean).join("\n");
  if (headerLines) {
    if (out.includes("; target triple = native host")) {
      out = out.replace("; target triple = native host", headerLines);
    } else if (!/^target triple = /m.test(out)) {
      out = `${headerLines}\n${out}`;
    }
  }
  const attrParts = [attrs.targetCpu, attrs.targetFeatures].filter(Boolean).join(" ");
  if (attrParts) {
    out = out.replace(/^(define [^\n{]+)\{/gm, (m, prefix) => (/#\d+\s*$/.test(prefix) ? m : `${prefix}#99 {`));
    out += `\nattributes #99 = { ${attrParts} }\n`;
  }
  return out;
}

export type LtoMode = "off" | "thin" | "full";
export type NativeOptLevel = "O0" | "O1" | "O2" | "O3";
export type NativeBuildProfile = "dev" | "fast" | "release";

export interface LlvmToolchainInfo {
  available: boolean;
  clangPath?: string;
  clangVersion?: string;
  hasLld: boolean;
  profdataPath?: string;
  installHint: string;
}

export interface NativeBuildOptions extends EmitLlvmOptions {
  /** Output kind: `"shared"` (.so/.dylib), `"static"` (.a archive), `"object"` (.o), `"exe"` (test CLI or custom `driverCSource`), or `"app"` (standalone CLI app returning exit code from `main`). */
  kind?: "shared" | "static" | "object" | "exe" | "app";
  /** Output file path. */
  outPath: string;
  /** Optional `.h` header output path. */
  headerOutPath?: string;
  /** Optional C driver source file (containing `main()`) when `kind === "exe"`. */
  driverCSource?: string;
  /**
   * Explicitly granted native POSIX capabilities (default-deny: `[]`).
   * Supported POSIX caps: `"os"`, `"fs"`, `"net"`, `"proc"`.
   * Only granted capabilities are compiled into `runtime/verin_posix.c` via `-DVERIN_CAP_*`;
   * ungranted capabilities are excluded at link time (zero OS/network/process symbols in the ELF).
   */
  allowCapabilities?: string[];
  /**
   * High-level native build profile (individual `optLevel`, `lto`, `hideRuntimeSymbols` override the preset):
   * - `"dev"`: `O1` + `lto="off"` (fastest cold builds, no LTO).
   * - `"fast"` (default): `O3` + `lto="thin"` + hidden runtime internals (340 ms warm, ~99.7% Full-LTO speed).
   * - `"release"`: `O3` + `lto="full"` + hidden runtime internals (maximum whole-program optimization).
   */
  profile?: NativeBuildProfile;
  /** Optimization level (`"O3"` default, or set by `profile`). */
  optLevel?: NativeOptLevel;
  /**
   * Link-Time Optimization mode:
   * - `"thin"` (default for `O2`/`O3`): ThinLTO cross-module inlining + incremental LLD cache.
   * - `"full"` (or `true`): Full LTO whole-program optimization.
   * - `"off"` (or `false`, default for `O0`/`O1`): No LTO, links precompiled runtime `.o`.
   */
  lto?: boolean | LtoMode;
  /**
   * Compile C11 runtime with `-fvisibility=hidden` for shared libraries (`true` default).
   * Keeps public `VERIN_API` FFI symbols and machine entrypoints exported while letting ThinLTO/FullLTO
   * dead-strip unused runtime functions for ~10x faster cold `.so` links and smaller shared libraries.
   */
  hideRuntimeSymbols?: boolean;
  /** Tune for current CPU (`-march=native`, `true` default unless `arch === "portable"`). */
  marchNative?: boolean;
  /** Target binary portability preset: `"native"` (single-tier `-march=native`, default) or `"portable"` (no `-march=native` + automatic SIMD multi-versioning). */
  arch?: "native" | "portable";
  /** Custom directory for content-hashed runtime & ThinLTO caches (defaults to `getDefaultRuntimeCacheDir()`). */
  cacheDir?: string;
  /** Disable reading/writing the shared runtime & ThinLTO cache (`false` default). */
  noCache?: boolean;
  /** Additional clang compiler flags (e.g. `-I/opt/openssl/include`, `-D...`). */
  extraCFlags?: string[];
  /** Additional linker flags (e.g. `-lpthread`, `-lssl`, `-lcrypto`). */
  extraLinkerFlags?: string[];
  /** Enable automatic 2-pass Profile-Guided Optimization (`-fprofile-generate` -> train on bench/views -> `llvm-profdata merge` -> `-fprofile-use`). */
  pgo?: boolean;
  /** Number of training iterations per bench/view during Auto-PGO (default: 200). */
  pgoIters?: number;
  /** Native GPU backend (`"cpu"` default fallback, or `"webgpu"` via dynamic `wgpu-native` / Dawn). */
  gpu?: "cpu" | "webgpu";
}

export interface NativeBuildResult {
  outPath: string;
  headerPath?: string;
  llBytes: number;
  clangVersion: string;
  lto: LtoMode;
  optLevel: NativeOptLevel;
  hideRuntimeSymbols: boolean;
  runtimeCacheHit: boolean;
  runtimeCachePath?: string;
  moduleCacheHit?: boolean;
  pgoApplied?: boolean;
  pgoProfileBytes?: number;
}

const RUNTIME_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "runtime");
const RUNTIME_CACHE_SCHEMA = "v1";

let cachedToolchainPathKey: string | undefined;
let cachedToolchainInfo: LlvmToolchainInfo | undefined;

export function getDefaultRuntimeCacheDir(): string {
  return join(tmpdir(), "verin-rt-cache");
}

export function resolveBuildProfile(profile: NativeBuildProfile | undefined): {
  optLevel: NativeOptLevel;
  lto: LtoMode;
  hideRuntimeSymbols: boolean;
} {
  if (profile === "dev") return { optLevel: "O1", lto: "off", hideRuntimeSymbols: true };
  if (profile === "release") return { optLevel: "O3", lto: "full", hideRuntimeSymbols: true };
  return { optLevel: "O3", lto: "thin", hideRuntimeSymbols: true };
}

export function resolveLtoMode(lto: boolean | LtoMode | undefined, optLevel: NativeOptLevel): LtoMode {
  if (lto === false || lto === "off") return "off";
  if (lto === true || lto === "full") return "full";
  if (lto === "thin") return "thin";
  return optLevel === "O0" || optLevel === "O1" ? "off" : "thin";
}

export function detectLlvmToolchain(): LlvmToolchainInfo {
  const pathKey = process.env.PATH ?? "";
  if (cachedToolchainInfo && cachedToolchainPathKey === pathKey) {
    return cachedToolchainInfo;
  }
  const installHint = "sudo apt update && sudo apt install -y clang lld llvm";
  let info: LlvmToolchainInfo;
  try {
    const clangPath = execFileSync("which", ["clang"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (!clangPath) {
      info = { available: false, hasLld: false, installHint };
    } else {
      const clangVersion = execFileSync(clangPath, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        .split("\n")[0]
        .trim();
      let hasLld = false;
      try {
        execFileSync("which", ["ld.lld"], { stdio: "ignore" });
        hasLld = true;
      } catch {
        hasLld = false;
      }
      let profdataPath: string | undefined;
      try {
        const p = execFileSync("which", ["llvm-profdata"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (p) profdataPath = p;
      } catch {
        profdataPath = undefined;
      }
      info = { available: true, clangPath, clangVersion, hasLld, profdataPath, installHint };
    }
  } catch {
    info = { available: false, hasLld: false, installHint };
  }
  cachedToolchainPathKey = pathKey;
  cachedToolchainInfo = info;
  return info;
}

function sanitizeCName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

/**
 * Generates a self-contained C11 CLI `main()` driver for `--target native` standalone executables.
 * Supports `--input k=v`, `--event name[:arg1,arg2]`, `--view name[:arg1,arg2]`, `--mode safe|fast`, `--fuel-limit <n>`.
 */
export function emitNativeCliDriverC(checked: CheckedProgram): string {
  const ir = buildIr(checked);
  const stateTable = ir.states.map((s) => `  { ${s.id}, ${JSON.stringify(s.name)} },`).join("\n");
  const eventTable = ir.events
    .filter((e) => !e.name.startsWith("__timer_"))
    .map((e) => `  { ${e.id}, ${JSON.stringify(e.name)} },`)
    .join("\n");
  const viewTable = ir.views.map((v) => `  { ${v.id}, ${JSON.stringify(v.name)} },`).join("\n");
  const inputSetters = ir.fields
    .filter((f) => f.scope === "input")
    .map(
      (f) =>
        `  if (strcmp(k, ${JSON.stringify(f.name)}) == 0) { verin_machine_set_input_${sanitizeCName(f.name)}(m, v); return 1; }`,
    )
    .join("\n");

  return `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "machine.h"

typedef struct { int32_t id; const char* name; } NamedId;
static const NamedId STATES[] = {\n${stateTable}\n  { -1, NULL }\n};
static const NamedId EVENTS[] = {\n${eventTable}\n  { -1, NULL }\n};
static const NamedId VIEWS[] = {\n${viewTable}\n  { -1, NULL }\n};

static const char* find_state_name(int32_t id) {
  for (int i = 0; STATES[i].name; i++) if (STATES[i].id == id) return STATES[i].name;
  return "unknown";
}
static int32_t find_id(const NamedId* tbl, const char* name) {
  for (int i = 0; tbl[i].name; i++) if (strcmp(tbl[i].name, name) == 0) return tbl[i].id;
  return -1;
}
static int32_t find_event_id(const char* name) {
  int32_t id = find_id(EVENTS, name);
  if (id >= 0) return id;
  char buf[160];
  size_t len = strlen(name);
  if (len >= sizeof(buf) - 3) len = sizeof(buf) - 3;
  memcpy(buf, name, len);
  buf[len] = '\\0';
  for (char* dot = strrchr(buf, '.'); dot && dot > buf; ) {
    dot[1] = '*';
    dot[2] = '\\0';
    id = find_id(EVENTS, buf);
    if (id >= 0) return id;
    *dot = '\\0';
    dot = strrchr(buf, '.');
  }
  return find_id(EVENTS, "*");
}
static VerinVal parse_scalar(VerinRtHeader* h, const char* raw) {
  if (strcmp(raw, "true") == 0) return VERIN_TRUE;
  if (strcmp(raw, "false") == 0) return VERIN_FALSE;
  if (strcmp(raw, "null") == 0) return VERIN_NULL;
  char* end = NULL;
  double d = strtod(raw, &end);
  if (end != raw && *end == '\\0') return verin_box_f64(d);
  return verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
}
static int set_named_input(VerinMachine* m, const char* k, VerinVal v) {
  (void)m; (void)k; (void)v;
${inputSetters}
  return 0;
}
static int32_t parse_args(VerinRtHeader* h, const char* arg_str, VerinVal* out, int32_t max_args) {
  if (!arg_str || !*arg_str) return 0;
  int32_t n = 0;
  const char* p = arg_str;
  while (*p && n < max_args) {
    const char* comma = strchr(p, ',');
    size_t len = comma ? (size_t)(comma - p) : strlen(p);
    char buf[512];
    if (len >= sizeof(buf)) len = sizeof(buf) - 1;
    memcpy(buf, p, len);
    buf[len] = '\\0';
    out[n++] = parse_scalar(h, buf);
    if (!comma) break;
    p = comma + 1;
  }
  return n;
}
static void print_json_val(VerinRtHeader* h, VerinVal v) {
  VerinVal j = verin_json_encode(h, v);
  VerinStr* s = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  fwrite(s->ptr, 1, s->len, stdout);
}

int main(int argc, char** argv) {
  int32_t fuel = 1000000;
  uint8_t fast = ${ir.mode === "fast" || ir.mode === "raw" ? 1 : 0};
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--mode") == 0 && i + 1 < argc) {
      const char* m_arg = argv[++i];
      fast = (strcmp(m_arg, "fast") == 0 || strcmp(m_arg, "raw") == 0) ? 1 : 0;
    }
    else if (strcmp(argv[i], "--fuel-limit") == 0 && i + 1 < argc) fuel = atoi(argv[++i]);
  }
  VerinMachine* m = verin_machine_new(fuel, fast);
  VerinRtHeader* h = (VerinRtHeader*)m;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--input") == 0 && i + 1 < argc) {
      const char* kv = argv[++i];
      const char* eq = strchr(kv, '=');
      if (eq) {
        char kbuf[128];
        size_t kl = (size_t)(eq - kv);
        if (kl >= sizeof(kbuf)) kl = sizeof(kbuf) - 1;
        memcpy(kbuf, kv, kl);
        kbuf[kl] = '\\0';
        set_named_input(m, kbuf, parse_scalar(h, eq + 1));
      }
    }
  }
  verin_machine_start(m);

  int printed_view = 0;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--event") == 0 && i + 1 < argc) {
      const char* spec = argv[++i];
      const char* colon = strchr(spec, ':');
      char ename[128];
      size_t el = colon ? (size_t)(colon - spec) : strlen(spec);
      if (el >= sizeof(ename)) el = sizeof(ename) - 1;
      memcpy(ename, spec, el);
      ename[el] = '\\0';
      int32_t ev_id = find_event_id(ename);
      if (ev_id < 0) {
        fprintf(stderr, "Unknown event '%s'\\n", ename);
        verin_machine_free(m);
        return 2;
      }
      VerinVal args[8];
      int32_t n = colon ? parse_args(h, colon + 1, args, 8) : 0;
      if (!verin_machine_step_fast(m, ev_id, n > 0 ? args : NULL, n)) {
        fprintf(stderr, "Event '%s' refused in state '%s'\\n", ename, find_state_name(h->state_id));
        verin_machine_free(m);
        return 2;
      }
    } else if (strcmp(argv[i], "--view") == 0 && i + 1 < argc) {
      const char* spec = argv[++i];
      const char* colon = strchr(spec, ':');
      char vname[128];
      size_t vl = colon ? (size_t)(colon - spec) : strlen(spec);
      if (vl >= sizeof(vname)) vl = sizeof(vname) - 1;
      memcpy(vname, spec, vl);
      vname[vl] = '\\0';
      int32_t vid = find_id(VIEWS, vname);
      if (vid < 0) {
        fprintf(stderr, "Unknown view '%s'\\n", vname);
        verin_machine_free(m);
        return 2;
      }
      verin_rt_reset_step(h);
      VerinVal args[8];
      int32_t n = colon ? parse_args(h, colon + 1, args, 8) : 0;
      VerinVal res = verin_machine_eval_view(m, vid, n > 0 ? args : NULL, n);
      print_json_val(h, res);
      putchar('\\n');
      printed_view = 1;
    }
  }
  if (!printed_view) {
    printf("{\\"state\\":\\"%s\\",\\"done\\":%s,\\"emits\\":[", find_state_name(h->state_id), h->done ? "true" : "false");
    for (uint32_t i = 0; i < h->emits.len; i++) {
      if (i > 0) putchar(',');
      printf("{\\"port\\":\\"%.*s\\",\\"args\\":[", (int)h->emits.items[i].port_len, h->emits.items[i].port);
      for (uint32_t j = 0; j < h->emits.items[i].argc; j++) {
        if (j > 0) putchar(',');
        print_json_val(h, h->emits.items[i].args[j]);
      }
      printf("]}");
    }
    printf("]}\\n");
  }
  verin_machine_free(m);
  return 0;
}
`;
}

function computeRuntimeCacheKey(params: {
  clangVersion: string;
  optLevel: NativeOptLevel;
  marchNative: boolean;
  fpic: boolean;
  hideVisibility: boolean;
  ltoMode: LtoMode;
  extraCFlags: string[];
}): string {
  const h = createHash("sha256");
  h.update(`${RUNTIME_CACHE_SCHEMA}\0`);
  h.update(`${params.clangVersion}\0`);
  h.update(`${process.platform}\0${process.arch}\0`);
  h.update(`${params.optLevel}\0${params.marchNative ? "native" : "generic"}\0`);
  h.update(`${params.fpic ? "pic" : "nopic"}\0${params.hideVisibility ? "hidden" : "default"}\0${params.ltoMode}\0`);
  h.update(`${params.extraCFlags.join("\x1f")}\0`);
  const entries = readdirSync(RUNTIME_DIR, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort();
  for (const name of entries) {
    h.update(`${name}\0`);
    h.update(readFileSync(join(RUNTIME_DIR, name)));
    h.update("\0");
  }
  return h.digest("hex").slice(0, 24);
}

function getOrBuildRuntimeArtifact(params: {
  clangPath: string;
  clangVersion: string;
  rtC: string;
  optLevel: NativeOptLevel;
  marchNative: boolean;
  fpic: boolean;
  hideVisibility: boolean;
  ltoMode: LtoMode;
  extraCFlags: string[];
  workDir: string;
  cacheDir: string;
  noCache: boolean;
}): { path: string; cacheHit: boolean } {
  const opt = `-${params.optLevel}`;
  const march = params.marchNative ? ["-march=native"] : [];
  const ext = params.ltoMode === "full" ? "bc" : "o";
  const ltoCompileFlags =
    params.ltoMode === "full"
      ? ["-emit-llvm", "-c"]
      : params.ltoMode === "thin"
        ? ["-flto=thin", "-c"]
        : ["-c"];

  const buildInto = (outFile: string) => {
    const rtArgs = [
      "-std=c11",
      opt,
      ...march,
      ...(params.fpic ? ["-fPIC"] : []),
      ...(params.hideVisibility ? ["-fvisibility=hidden"] : []),
      ...params.extraCFlags,
      ...ltoCompileFlags,
      `-I${RUNTIME_DIR}`,
      params.rtC,
      "-o",
      outFile,
    ];
    execFileSync(params.clangPath, rtArgs, { stdio: "pipe" });
  };

  if (params.noCache) {
    const uncachedPath = join(params.workDir, `verin_rt.${ext}`);
    buildInto(uncachedPath);
    return { path: uncachedPath, cacheHit: false };
  }

  mkdirSync(params.cacheDir, { recursive: true });
  const key = computeRuntimeCacheKey({
    clangVersion: params.clangVersion,
    optLevel: params.optLevel,
    marchNative: params.marchNative,
    fpic: params.fpic,
    hideVisibility: params.hideVisibility,
    ltoMode: params.ltoMode,
    extraCFlags: params.extraCFlags,
  });
  const visTag = params.hideVisibility ? "hid" : "exp";
  const cachePath = join(
    params.cacheDir,
    `rt-${params.ltoMode}-${params.optLevel}-${params.fpic ? "pic" : "nopic"}-${visTag}-${key}.${ext}`,
  );
  if (existsSync(cachePath)) {
    return { path: cachePath, cacheHit: true };
  }

  const tmpPath = join(
    params.cacheDir,
    `.tmp-${process.pid}-${randomBytes(4).toString("hex")}.${ext}`,
  );
  try {
    buildInto(tmpPath);
    renameSync(tmpPath, cachePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
  return { path: cachePath, cacheHit: false };
}

interface LlvmShard {
  ll: string;
}

/**
 * Splits a large Verin-emitted `.ll` module into `numShards` balanced translation units so
 * `clang -c` can optimize them in parallel across CPU cores and cache each shard independently.
 * Returns `null` if the IR contains an unexpected global form (safe single-file fallback).
 */
function shardLlvmModule(llContent: string, numShards: number): LlvmShard[] | null {
  if (numShards < 2) return null;
  const lines = llContent.split("\n");
  const headerLines: string[] = [];
  const footerLines: string[] = [];
  const shard0Globals: string[] = [];
  const externGlobals: string[] = [];
  const inlineHelpers: string[] = [];

  interface FnBlock {
    unit: string;
    sym: string;
    defLines: string[];
    declLine: string;
  }
  const fns: FnBlock[] = [];

  let i = 0;
  while (i < lines.length) {
    const ln = lines[i]!;
    if (ln.startsWith("define ")) {
      const fnLines: string[] = [ln];
      i++;
      while (i < lines.length) {
        fnLines.push(lines[i]!);
        if (lines[i] === "}") {
          i++;
          break;
        }
        i++;
      }
      // Keep small `inlinehint` runtime helpers duplicated as `internal` in every shard
      // so LLVM's inliner can still inline them into hot loops in every shard.
      if (ln.startsWith("define internal ") && /\binlinehint\s*\{$/.test(ln)) {
        inlineHelpers.push(fnLines.join("\n"));
        continue;
      }
      // Extract symbol + clean declaration header (everything up to closing `)` of params)
      const closeParen = ln.lastIndexOf(")");
      if (closeParen < 0) return null;
      let defHead = ln;
      let declHead = ln.slice(0, closeParen + 1);
      if (defHead.startsWith("define internal ")) {
        defHead = "define hidden " + defHead.slice("define internal ".length);
        declHead = "declare hidden " + declHead.slice("define internal ".length);
      } else {
        declHead = "declare " + declHead.slice("define ".length);
      }
      if (/\bcold\b/.test(ln.slice(closeParen + 1))) declHead += " cold";
      if (/\bnoreturn\b/.test(ln.slice(closeParen + 1))) declHead += " noreturn";
      fnLines[0] = defHead;

      const symM = ln.match(/@([A-Za-z0-9_$.]+)/);
      const sym = symM ? symM[1]! : `fn_${fns.length}`;
      const unitM = sym.match(/^verin_fn_(?:__u_)?([A-Za-z0-9_]+?)__/);
      const unit = unitM ? unitM[1]! : "__main__";
      fns.push({ unit, sym, defLines: fnLines, declLine: declHead });
      continue;
    }

    if (ln.startsWith("@")) {
      if (ln.includes("= external ")) {
        headerLines.push(ln);
      } else {
        const pm = ln.match(
          /^(@[A-Za-z0-9_$.]+)\s*=\s*private\s+(unnamed_addr\s+)?constant\s+((?:\[\d+\s+x\s+[^\]]+\])|%[A-Za-z0-9_$.]+|[a-z0-9]+)\s+/,
        );
        if (pm) {
          shard0Globals.push(ln.replace("= private ", "= hidden "));
          externGlobals.push(`${pm[1]} = external hidden ${pm[2] ?? ""}constant ${pm[3]}`);
        } else {
          const im = ln.match(
            /^(@[A-Za-z0-9_$.]+)\s*=\s*internal\s+global\s+((?:\[\d+\s+x\s+[^\]]+\])|%[A-Za-z0-9_$.]+|[a-z0-9]+)\s+/,
          );
          if (im) {
            shard0Globals.push(ln.replace("= internal ", "= hidden "));
            externGlobals.push(`${im[1]} = external hidden global ${im[2]}`);
          } else {
            return null;
          }
        }
      }
      i++;
      continue;
    }

    if (ln.startsWith("!") || ln.startsWith("attributes #")) {
      footerLines.push(ln);
      i++;
      continue;
    }

    if (ln.length > 0) {
      headerLines.push(ln);
    }
    i++;
  }

  if (fns.length < numShards * 2) return null;

  // Group by Verin unit for intra-unit inlining + incremental cache locality,
  // splitting any oversized unit whose lines exceed 1.15x ideal shard budget.
  const totalFnLines = fns.reduce((s, f) => s + f.defLines.length, 0);
  const maxGroupLines = Math.max(4000, Math.floor((totalFnLines / numShards) * 1.15));
  const byUnit = new Map<string, FnBlock[]>();
  for (const fn of fns) {
    let g = byUnit.get(fn.unit);
    if (!g) {
      g = [];
      byUnit.set(fn.unit, g);
    }
    g.push(fn);
  }
  const packs: Array<{ fns: FnBlock[]; lines: number }> = [];
  for (const group of byUnit.values()) {
    const sum = group.reduce((s, f) => s + f.defLines.length, 0);
    if (sum <= maxGroupLines) {
      packs.push({ fns: group, lines: sum });
    } else {
      for (const fn of group) packs.push({ fns: [fn], lines: fn.defLines.length });
    }
  }
  // LPT bin-packing (largest packs first into lightest shard)
  packs.sort((a, b) => b.lines - a.lines);
  const shardFns: FnBlock[][] = Array.from({ length: numShards }, () => []);
  const shardLoads = new Array<number>(numShards).fill(0);
  // Shard 0 also owns module globals, give it a small initial weight
  shardLoads[0] = Math.floor(shard0Globals.length * 0.5);
  for (const pack of packs) {
    let best = 0;
    for (let s = 1; s < numShards; s++) {
      if (shardLoads[s]! < shardLoads[best]!) best = s;
    }
    for (const fn of pack.fns) shardFns[best]!.push(fn);
    shardLoads[best]! += pack.lines;
  }

  const allDecls = fns.map((f) => ({ sym: f.sym, decl: f.declLine }));
  const headerStr = headerLines.join("\n");
  const helperStr = inlineHelpers.join("\n\n");
  const footerStr = footerLines.join("\n");

  const shards: LlvmShard[] = [];
  for (let s = 0; s < numShards; s++) {
    const owned = new Set(shardFns[s]!.map((f) => f.sym));
    const crossDecls = allDecls.filter((d) => !owned.has(d.sym)).map((d) => d.decl);
    const parts: string[] = [
      headerStr,
      s === 0 ? shard0Globals.join("\n") : externGlobals.join("\n"),
      crossDecls.join("\n"),
      helperStr,
      shardFns[s]!.map((f) => f.defLines.join("\n")).join("\n\n"),
      footerStr,
      "",
    ];
    shards.push({ ll: parts.filter((p) => p.length > 0).join("\n\n") });
  }
  return shards;
}

const PARALLEL_CLANG_RUNNER = `
const { spawn } = require("node:child_process");
const jobs = JSON.parse(process.argv[1]);
const maxConc = Math.max(1, Number(process.argv[2]) || 4);
let next = 0, running = 0, failed = null;
function pump() {
  if (failed) return;
  while (running < maxConc && next < jobs.length) {
    const job = jobs[next++];
    running++;
    const child = spawn(job.cmd, job.args, { stdio: ["ignore", "pipe", "pipe"] });
    let errBuf = "";
    child.stderr.on("data", (d) => { errBuf += d.toString("utf8"); });
    child.on("close", (code) => {
      running--;
      if (code !== 0 && !failed) {
        failed = errBuf || ("clang exited with code " + code);
        process.stderr.write(failed);
        process.exit(code || 1);
      }
      if (running === 0 && next >= jobs.length) process.exit(0);
      pump();
    });
    child.on("error", (e) => {
      if (!failed) { failed = e.message; process.stderr.write(failed); process.exit(1); }
    });
  }
}
if (jobs.length === 0) process.exit(0);
pump();
`;

function getOrBuildModuleArtifact(params: {
  clangPath: string;
  clangVersion: string;
  llContent: string;
  llPath: string;
  optLevel: NativeOptLevel;
  marchNative: boolean;
  fpic: boolean;
  ltoMode: LtoMode;
  noMathErrno: boolean;
  extraCFlags: string[];
  workDir: string;
  cacheDir: string;
  noCache: boolean;
  hasLld?: boolean;
}): { path: string; cacheHit: boolean } {
  const opt = `-${params.optLevel}`;
  const march = params.marchNative ? ["-march=native"] : [];
  const ext = params.ltoMode === "full" ? "bc" : "o";
  const ltoCompileFlags =
    params.ltoMode === "full"
      ? ["-emit-llvm", "-c"]
      : params.ltoMode === "thin"
        ? ["-flto=thin", "-c"]
        : ["-c"];

  const buildSingleInto = (outFile: string) => {
    const args = [
      opt,
      ...march,
      ...(params.noMathErrno ? ["-fno-math-errno"] : []),
      ...(params.fpic ? ["-fPIC"] : []),
      "-Wno-override-module",
      ...params.extraCFlags,
      ...ltoCompileFlags,
      params.llPath,
      "-o",
      outFile,
    ];
    execFileSync(params.clangPath, args, { stdio: "pipe" });
  };

  const buildInto = (outFile: string) => {
    const nCpus = Math.min(cpus().length, 8);
    if (
      params.ltoMode === "off" &&
      params.llContent.length > 1_500_000 &&
      nCpus >= 2 &&
      process.env.VERIN_NO_SHARD !== "1"
    ) {
      const shards = shardLlvmModule(params.llContent, nCpus);
      if (shards) {
        const shardCacheDir = join(params.cacheDir, "shards");
        if (!params.noCache) mkdirSync(shardCacheDir, { recursive: true });
        const shardObjs: string[] = [];
        const jobs: Array<{ cmd: string; args: string[]; tmpOut: string; finalOut: string }> = [];
        const baseFlags = [
          opt,
          ...march,
          ...(params.noMathErrno ? ["-fno-math-errno"] : []),
          ...(params.fpic ? ["-fPIC"] : []),
          "-Wno-override-module",
          ...params.extraCFlags,
          "-c",
        ];
        const flagKey = [
          RUNTIME_CACHE_SCHEMA,
          params.clangVersion,
          params.optLevel,
          params.marchNative ? "1" : "0",
          params.fpic ? "1" : "0",
          params.noMathErrno ? "1" : "0",
          params.extraCFlags.join("\0"),
        ].join("\0");

        for (let si = 0; si < shards.length; si++) {
          const sLl = shards[si]!.ll;
          if (!params.noCache) {
            const sh = createHash("sha256").update(flagKey).update("\0").update(sLl).digest("hex").slice(0, 24);
            const cachedObj = join(shardCacheDir, `shard-${params.optLevel}-${params.fpic ? "pic" : "nopic"}-${sh}.o`);
            shardObjs.push(cachedObj);
            if (!existsSync(cachedObj)) {
              const sLlPath = join(params.workDir, `shard_${si}.ll`);
              writeFileSync(sLlPath, sLl, "utf8");
              const tmpOut = join(shardCacheDir, `.tmp-${process.pid}-${si}-${randomBytes(4).toString("hex")}.o`);
              jobs.push({ cmd: params.clangPath, args: [...baseFlags, sLlPath, "-o", tmpOut], tmpOut, finalOut: cachedObj });
            }
          } else {
            const sLlPath = join(params.workDir, `shard_${si}.ll`);
            const sObjPath = join(params.workDir, `shard_${si}.o`);
            writeFileSync(sLlPath, sLl, "utf8");
            shardObjs.push(sObjPath);
            jobs.push({ cmd: params.clangPath, args: [...baseFlags, sLlPath, "-o", sObjPath], tmpOut: sObjPath, finalOut: sObjPath });
          }
        }

        if (jobs.length > 0) {
          try {
            execFileSync(
              process.execPath,
              ["-e", PARALLEL_CLANG_RUNNER, JSON.stringify(jobs.map((j) => ({ cmd: j.cmd, args: j.args }))), String(nCpus)],
              { stdio: "pipe" },
            );
            for (const j of jobs) {
              if (j.tmpOut !== j.finalOut) renameSync(j.tmpOut, j.finalOut);
            }
          } catch (err) {
            for (const j of jobs) {
              if (j.tmpOut !== j.finalOut) rmSync(j.tmpOut, { force: true });
            }
            throw err;
          }
        }

        // Combine shard objects into a single relocatable object file via `ld.lld -r` or `ld -r`
        const ldBin = params.hasLld && process.platform === "linux" ? "ld.lld" : "ld";
        execFileSync(ldBin, ["-r", ...shardObjs, "-o", outFile], { stdio: "pipe" });
        return;
      }
    }
    buildSingleInto(outFile);
  };

  if (params.noCache) {
    const uncachedPath = join(params.workDir, `mod_${randomBytes(4).toString("hex")}.${ext}`);
    buildInto(uncachedPath);
    return { path: uncachedPath, cacheHit: false };
  }

  const modCacheDir = join(params.cacheDir, "modules");
  mkdirSync(modCacheDir, { recursive: true });
  const h = createHash("sha256");
  h.update(RUNTIME_CACHE_SCHEMA);
  h.update("\0");
  h.update(params.clangVersion);
  h.update("\0");
  h.update(params.optLevel);
  h.update("\0");
  h.update(params.marchNative ? "1" : "0");
  h.update("\0");
  h.update(params.fpic ? "1" : "0");
  h.update("\0");
  h.update(params.ltoMode);
  h.update("\0");
  h.update(params.noMathErrno ? "1" : "0");
  h.update("\0");
  h.update(params.extraCFlags.join("\0"));
  h.update("\0");
  h.update(params.llContent);
  const key = h.digest("hex").slice(0, 24);
  const cachePath = join(
    modCacheDir,
    `mod-${params.ltoMode}-${params.optLevel}-${params.fpic ? "pic" : "nopic"}-${key}.${ext}`,
  );
  if (existsSync(cachePath)) {
    return { path: cachePath, cacheHit: true };
  }

  const tmpPath = join(modCacheDir, `.tmp-${process.pid}-${randomBytes(4).toString("hex")}.${ext}`);
  try {
    buildInto(tmpPath);
    renameSync(tmpPath, cachePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
  return { path: cachePath, cacheHit: false };
}

/**
 * Compiles a checked StateScript program to a native binary / shared library / object
 * via LLVM IR (`.ll`) + content-hashed cached C11 runtime (`.o`/`.bc`) + configurable LTO (`off` | `thin` | `full`).
 */
const NATIVE_POSIX_CAP_BITS: Record<string, { macro: string; bit: number }> = {
  os: { macro: "VERIN_CAP_OS", bit: 1 << 0 },
  fs: { macro: "VERIN_CAP_FS", bit: 1 << 1 },
  net: { macro: "VERIN_CAP_NET", bit: 1 << 2 },
  proc: { macro: "VERIN_CAP_PROC", bit: 1 << 3 },
  git: { macro: "VERIN_CAP_GIT", bit: 1 << 4 },
  sh: { macro: "VERIN_CAP_SH", bit: 1 << 5 },
};

function emitNativeAppDriverC(checked: CheckedProgram, allowFs = false, allowInspectSocket = false): string {
  const ir = buildIr(checked);
  const tickEv = ir.events.find((e) => e.name === "tick");
  const restartedEv = ir.events.find((e) => e.name === "restarted");
  const shutdownEv = ir.events.find((e) => e.name === "shutdown");
  const activeConnsVw = ir.views.find(
    (v) => (v.name === "active_conns" || v.name === "activeConns") && v.params.length === 0,
  );
  const activitySeqVw = ir.views.find(
    (v) => (v.name === "activity_seq" || v.name === "activitySeq") && v.params.length === 0,
  );
  const useInspect = allowInspectSocket && Boolean(tickEv);

  const activeConnsExpr = activeConnsVw
    ? `{ VerinVal _ac = verin_machine_eval_view(m, ${activeConnsVw.id}, NULL, 0); cur_active = verin_is_num(_ac) ? verin_unbox_i32(_ac) : 0; }`
    : `cur_active = 0;`;
  const activitySeqExpr = activitySeqVw
    ? `{ VerinVal _as = verin_machine_eval_view(m, ${activitySeqVw.id}, NULL, 0); cur_act_seq = verin_is_num(_as) ? (int64_t)verin_unbox_f64(_as) : 0; }`
    : `cur_act_seq = 0;`;

  const restartedCall = restartedEv
    ? `      if (!h->done) verin_machine_step_fast(m, ${restartedEv.id}, NULL, 0);\n`
    : "";
  const shutdownCall = shutdownEv
    ? `  if (!h->done) verin_machine_step_fast(m, ${shutdownEv.id}, NULL, 0);\n`
    : "";

  const zeroArgViews = ir.views.filter((v) => v.params.length === 0);
  const inspectViewEmitC = zeroArgViews
    .map(
      (v, idx) =>
        `    { VerinVal _vv = verin_machine_eval_view(m, ${v.id}, NULL, 0); VerinVal _vj = verin_json_encode(h, _vv); VerinStr* _vs = verin_is_str(_vj) ? verin_as_str(_vj) : NULL; ` +
        `if (_vs) { if (${idx > 0 ? "1" : "0"}) (void)drv_write_all(cfd, ",", 1); ` +
        `(void)drv_write_all(cfd, ${JSON.stringify(`"${v.name}":`)}, ${v.name.length + 3}); ` +
        `(void)drv_write_all(cfd, _vs->ptr, _vs->len); } }`,
    )
    .join("\n");

  const tickLoop = tickEv
    ? `  uint32_t prev_tseq = h->transition_seq;
  int64_t prev_act_seq = -1;
  int64_t last_active_ms = drv_mono_ms();
  int64_t last_flush_ms = last_active_ms;
  int32_t cur_active = 0;
  int64_t cur_act_seq = 0;
  ${activitySeqExpr}
  prev_act_seq = cur_act_seq;
  while (!h->done && !g_verin_stop) {
${useInspect ? "    if (inspect_fd >= 0) drv_serve_inspect(inspect_fd, m, boot_ms);\n" : ""}    verin_machine_step_fast(m, ${tickEv.id}, NULL, 0);
${useInspect ? "    if (inspect_fd >= 0) drv_serve_inspect(inspect_fd, m, boot_ms);\n" : ""}    int64_t now_ms = drv_mono_ms();
    ${activeConnsExpr}
    ${activitySeqExpr}
    if (cur_active > 0 || cur_act_seq != prev_act_seq || h->transition_seq != prev_tseq) {
      last_active_ms = now_ms;
      prev_act_seq = cur_act_seq;
      prev_tseq = h->transition_seq;
    }
    if (g_verin_drain_idle && cur_active == 0) {
      break;
    }
    if (idle_timeout_ms > 0 && cur_active == 0 && (now_ms - last_active_ms) >= idle_timeout_ms) {
      break;
    }
    if (snap_path && (now_ms - last_flush_ms) >= flush_interval_ms) {
      int changed = drv_save_snapshot(m, snap_path, &last_snap, &last_snap_len, 0);
      if (changed > 0) last_active_ms = now_ms;
      last_flush_ms = now_ms;
    }
  }\n`
    : "";

  const inspectHeadersC = useInspect ? "#include <sys/socket.h>\n#include <sys/time.h>\n#include <sys/un.h>\n" : "";
  const inspectHelpersC = useInspect
    ? `
static int drv_open_inspect_socket(const char* path) {
  if (!path || !*path) return -1;
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  if (strlen(path) >= sizeof(addr.sun_path)) return -1;
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  int fl = fcntl(fd, F_GETFL, 0);
  if (fl >= 0) fcntl(fd, F_SETFL, fl | O_NONBLOCK);
  int fdfl = fcntl(fd, F_GETFD, 0);
  if (fdfl >= 0) fcntl(fd, F_SETFD, fdfl | FD_CLOEXEC);
  unlink(path);
  addr.sun_family = AF_UNIX;
  memcpy(addr.sun_path, path, strlen(path) + 1);
  if (bind(fd, (struct sockaddr*)&addr, sizeof(addr)) != 0) {
    close(fd);
    return -1;
  }
  chmod(path, 0600);
  if (listen(fd, 8) != 0) {
    close(fd);
    unlink(path);
    return -1;
  }
  return fd;
}

static void drv_serve_inspect(int sock_fd, VerinMachine* m, int64_t boot_ms) {
  if (sock_fd < 0) return;
  VerinRtHeader* h = (VerinRtHeader*)m;
  for (int served = 0; served < 8; served++) {
    int cfd = accept(sock_fd, NULL, NULL);
    if (cfd < 0) break;
    struct timeval tv;
    tv.tv_sec = 0;
    tv.tv_usec = 50000;
    (void)setsockopt(cfd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    char hdr[256];
    int64_t up = drv_mono_ms() - boot_ms;
    int hlen = snprintf(
      hdr,
      sizeof(hdr),
      "{\\"ok\\":true,\\"pid\\":%d,\\"stateId\\":%d,\\"done\\":%s,\\"transitionSeq\\":%u,\\"uptimeMs\\":%lld,\\"snapshot\\":",
      (int)getpid(),
      (int)h->state_id,
      h->done ? "true" : "false",
      (unsigned)h->transition_seq,
      (long long)(up >= 0 ? up : 0)
    );
    if (hlen > 0) (void)drv_write_all(cfd, hdr, (size_t)hlen);
    VerinVal sv = verin_machine_snapshot_json(m);
    if (verin_is_str(sv)) {
      VerinStr* s = verin_as_str(sv);
      (void)drv_write_all(cfd, s->ptr, s->len);
    } else {
      (void)drv_write_all(cfd, "null", 4);
    }
    (void)drv_write_all(cfd, ",\\"views\\":{", 10);
${inspectViewEmitC}
    (void)drv_write_all(cfd, "}}\\n", 3);
    verin_rt_reset_step(h);
    close(cfd);
  }
}
`
    : "";

  return `#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
${inspectHeadersC}#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include "machine.h"

#if defined(__GNUC__) || defined(__clang__)
extern void verin_posix_set_args(int argc, char** argv) __attribute__((weak));
#endif

static volatile sig_atomic_t g_verin_stop = 0;
static volatile sig_atomic_t g_verin_drain_idle = 0;

static void drv_on_stop_signal(int sig) {
  (void)sig;
  g_verin_stop = 1;
}

static void drv_on_drain_signal(int sig) {
  (void)sig;
  g_verin_drain_idle = 1;
}

static void drv_install_signals(void) {
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = drv_on_stop_signal;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = 0; /* No SA_RESTART so poll() wakes immediately on EINTR */
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sa.sa_handler = drv_on_drain_signal;
  sigaction(SIGUSR1, &sa, NULL);
  sa.sa_handler = SIG_IGN;
  sigaction(SIGPIPE, &sa, NULL);
}

static int64_t drv_mono_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static int64_t drv_parse_duration_ms(const char* s) {
  if (!s || !*s) return 0;
  char* end = NULL;
  double val = strtod(s, &end);
  if (end == s || val <= 0.0) return 0;
  double mult = 1000.0;
  if (end && *end) {
    if (strcmp(end, "ms") == 0) mult = 1.0;
    else if (strcmp(end, "s") == 0) mult = 1000.0;
    else if (strcmp(end, "m") == 0) mult = 60.0 * 1000.0;
    else if (strcmp(end, "h") == 0) mult = 3600.0 * 1000.0;
    else if (strcmp(end, "d") == 0) mult = 86400.0 * 1000.0;
  }
  return (int64_t)(val * mult);
}

${allowFs ? `static int drv_mkdir_p(const char* path, mode_t mode) {
  char tmp[4096];
  size_t n = strlen(path);
  if (n == 0 || n >= sizeof(tmp)) return -1;
  memcpy(tmp, path, n + 1);
  for (char* p = tmp + 1; *p; p++) {
    if (*p == '/') {
      *p = '\\0';
      if (mkdir(tmp, mode) != 0 && errno != EEXIST) return -1;
      *p = '/';
    }
  }
  if (mkdir(tmp, mode) != 0 && errno != EEXIST) return -1;
  return 0;
}

static void drv_ensure_parent_dir(const char* filepath) {
  char dir[4096];
  size_t n = strlen(filepath);
  if (n == 0 || n >= sizeof(dir)) return;
  memcpy(dir, filepath, n + 1);
  char* slash = strrchr(dir, '/');
  if (slash && slash != dir) {
    *slash = '\\0';
    drv_mkdir_p(dir, 0750);
  }
}` : `static void drv_ensure_parent_dir(const char* filepath) { (void)filepath; }`}

static int drv_write_all(int fd, const char* data, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t w = write(fd, data + off, len - off);
    if (w < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    off += (size_t)w;
  }
  return 0;
}

static int drv_write_atomic(const char* path, const char* data, size_t len) {
  drv_ensure_parent_dir(path);
  char tmp_path[4200];
  snprintf(tmp_path, sizeof(tmp_path), "%s.tmp.%ld", path, (long)getpid());
  int fd = open(tmp_path, O_CREAT | O_TRUNC | O_WRONLY, 0600);
  if (fd < 0) return -1;
  int ok = (drv_write_all(fd, data, len) == 0 && fsync(fd) == 0);
  if (close(fd) != 0) ok = 0;
  if (ok) ok = (rename(tmp_path, path) == 0);
  if (!ok) unlink(tmp_path);
  return ok ? 0 : -1;
}

static char* drv_read_file(const char* path, size_t* out_len) {
  *out_len = 0;
  FILE* f = fopen(path, "rb");
  if (!f) return NULL;
  if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return NULL; }
  long sz = ftell(f);
  if (sz < 0 || sz > 32L * 1024L * 1024L) { fclose(f); return NULL; }
  if (fseek(f, 0, SEEK_SET) != 0) { fclose(f); return NULL; }
  char* buf = (char*)malloc((size_t)sz + 1u);
  if (!buf) { fclose(f); return NULL; }
  size_t rd = sz > 0 ? fread(buf, 1, (size_t)sz, f) : 0;
  fclose(f);
  buf[rd] = '\\0';
  *out_len = rd;
  return buf;
}

static const char* drv_restore_err_msg(int32_t rc) {
  switch (rc) {
    case -1: return "invalid snapshot JSON";
    case -2: return "unknown state in snapshot";
    case -3: return "unsupported snapshot version (no matching migrate handler)";
    case -4: return "post-restore invariant violated";
    default: return "restore failed";
  }
}

static int drv_save_snapshot(
  VerinMachine* m,
  const char* snap_path,
  char** last_snap,
  size_t* last_snap_len,
  int force
) {
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal sv = verin_machine_snapshot_json(m);
  if (!verin_is_str(sv)) {
    verin_rt_reset_step(h);
    return -1;
  }
  VerinStr* s = verin_as_str(sv);
  if (!force && *last_snap && *last_snap_len == s->len && memcmp(*last_snap, s->ptr, s->len) == 0) {
    verin_rt_reset_step(h);
    return 0;
  }
  int wr = drv_write_atomic(snap_path, s->ptr, s->len);
  if (wr == 0) {
    char* copy = (char*)realloc(*last_snap, s->len + 1u);
    if (copy) {
      memcpy(copy, s->ptr, s->len);
      copy[s->len] = '\\0';
      *last_snap = copy;
      *last_snap_len = s->len;
    }
  }
  verin_rt_reset_step(h);
  return wr == 0 ? 1 : -1;
}
${inspectHelpersC}
int main(int argc, char** argv) {
  const char* snap_path = NULL;
  const char* check_migrate_path = NULL;
  const char* inspect_path = getenv("VERIN_INSPECT_SOCKET");
  int64_t idle_timeout_ms = 0;
  int64_t flush_interval_ms = 5000;
  int64_t boot_ms = drv_mono_ms();
  (void)idle_timeout_ms;
  (void)flush_interval_ms;
  (void)boot_ms;
  (void)inspect_path;

  char** filtered_argv = (char**)malloc((size_t)(argc + 1) * sizeof(char*));
  int filtered_argc = 0;
  if (filtered_argv && argc > 0) filtered_argv[filtered_argc++] = argv[0];

  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--snapshot") == 0 && i + 1 < argc) {
      snap_path = argv[++i];
    } else if (strcmp(argv[i], "--check-migrate") == 0 && i + 1 < argc) {
      check_migrate_path = argv[++i];
    } else if (strcmp(argv[i], "--inspect-socket") == 0 && i + 1 < argc) {
      inspect_path = argv[++i];
    } else if (strcmp(argv[i], "--idle-timeout") == 0 && i + 1 < argc) {
      idle_timeout_ms = drv_parse_duration_ms(argv[++i]);
    } else if (strcmp(argv[i], "--flush-interval") == 0 && i + 1 < argc) {
      int64_t v = drv_parse_duration_ms(argv[++i]);
      if (v > 0) flush_interval_ms = v;
    } else if (filtered_argv) {
      filtered_argv[filtered_argc++] = argv[i];
    }
  }
  if (filtered_argv) filtered_argv[filtered_argc] = NULL;

#if defined(__GNUC__) || defined(__clang__)
  if (verin_posix_set_args) verin_posix_set_args(filtered_argv ? filtered_argc : argc, filtered_argv ? filtered_argv : argv);
#endif

  /* Dry-run migration check mode: never starts sockets or modifies snapshot file */
  if (check_migrate_path) {
    size_t slen = 0;
    char* sbuf = drv_read_file(check_migrate_path, &slen);
    if (!sbuf || slen == 0) {
      free(sbuf);
      free(filtered_argv);
      printf("{\\"ok\\":false,\\"rc\\":-1,\\"error\\":\\"unable to read snapshot file\\"}\\n");
      return 1;
    }
    VerinMachine* m = verin_machine_new(100000000, 0);
    VerinRtHeader* h = (VerinRtHeader*)m;
    int32_t rc = verin_machine_restore_json(m, verin_str_lit(h, sbuf, (uint32_t)slen));
    free(sbuf);
    if (rc < 0) {
      printf("{\\"ok\\":false,\\"rc\\":%d,\\"error\\":\\"%s\\"}\\n", (int)rc, drv_restore_err_msg(rc));
      verin_machine_free(m);
      free(filtered_argv);
      return 1;
    }
    verin_rt_reset_step(h);
    VerinVal out_sv = verin_machine_snapshot_json(m);
    VerinStr* os = verin_is_str(out_sv) ? verin_as_str(out_sv) : NULL;
    printf("{\\"ok\\":true,\\"migrated\\":%s,\\"rc\\":%d,\\"snapshot\\":%.*s}\\n",
      rc == 1 ? "true" : "false",
      (int)rc,
      os ? (int)os->len : 4,
      os ? os->ptr : "null");
    verin_machine_free(m);
    free(filtered_argv);
    return 0;
  }

  drv_install_signals();

  VerinMachine* m = verin_machine_new(100000000, 1);
  VerinRtHeader* h = (VerinRtHeader*)m;
  char* last_snap = NULL;
  size_t last_snap_len = 0;
  int restored = 0;

  if (snap_path) {
    size_t slen = 0;
    char* sbuf = drv_read_file(snap_path, &slen);
    if (sbuf && slen > 0) {
      int32_t rrc = verin_machine_restore_json(m, verin_str_lit(h, sbuf, (uint32_t)slen));
      free(sbuf);
      if (rrc < 0) {
        fprintf(stderr, "verin: failed to restore snapshot '%s' (rc=%d: %s)\\n",
          snap_path, (int)rrc, drv_restore_err_msg(rrc));
        verin_machine_free(m);
        free(filtered_argv);
        return 1;
      }
      verin_rt_reset_step(h);
      restored = 1;
${restartedCall}    } else {
      free(sbuf);
    }
  }

  if (!restored) {
    verin_machine_start(m);
  }

${useInspect ? "  int inspect_fd = drv_open_inspect_socket(inspect_path);\n  (void)inspect_fd;\n" : ""}
${tickLoop}${shutdownCall}${useInspect ? "  if (inspect_fd >= 0) {\n    close(inspect_fd);\n    if (inspect_path && *inspect_path) unlink(inspect_path);\n  }\n" : ""}  if (snap_path) {
    (void)drv_save_snapshot(m, snap_path, &last_snap, &last_snap_len, 1);
  }

  int rc = (g_verin_stop || g_verin_drain_idle)
    ? 0
    : (verin_is_num(h->output) ? verin_unbox_i32(h->output) : 0);
  free(last_snap);
  verin_machine_free(m);
  free(filtered_argv);
  return rc;
}
`;
}

function cEscapeString(s: string): string {
  return JSON.stringify(s);
}

function emitNativeGpuRegistryC(checked: CheckedProgram): string {
  const descs = emitGpuDescriptors(checked);
  const structByName = new Map((checked.gpuMeta?.structs ?? []).map((s) => [s.name, s]));
  const elemEnum = (t: string): string =>
    t === "i32" ? "VERIN_GPU_T_I32" : t === "u32" ? "VERIN_GPU_T_U32" : "VERIN_GPU_T_F32";

  const lines: string[] = [
    `/* Auto-generated Verin Native GPU Kernel Registry */`,
    `#include "verin_gpu.h"`,
    ``,
  ];

  for (const d of descs) {
    if (d.bindings.length > 0) {
      lines.push(`static const VerinGpuBufDesc verin_gpu_bufs_${d.id}[] = {`);
      for (const b of d.bindings) {
        let soaIdx = -1;
        if (b.soaField) {
          const pDesc = d.params[b.paramIndex];
          const sName = pDesc?.typeName.replace(/^soa\s+/, "").replace(/\[\]$/, "").trim();
          const st = sName ? structByName.get(sName) : undefined;
          if (st) {
            soaIdx = st.fields.findIndex((f) => f.name === b.soaField);
          }
        }
        lines.push(
          `  { ${b.binding}u, ${b.paramIndex}u, ${soaIdx}, ${elemEnum(b.elemType)}, ${b.access === "read_write" ? 1 : 0}, ${b.atomic ? 1 : 0}, 0 },`,
        );
      }
      lines.push(`};`);
    }
    if (d.uniforms && d.uniforms.fields.length > 0) {
      lines.push(`static const VerinGpuUniformFieldDesc verin_gpu_ufields_${d.id}[] = {`);
      for (const uf of d.uniforms.fields) {
        lines.push(
          `  { ${uf.paramIndex}u, ${uf.offset}u, ${elemEnum(uf.wgslType)}, ${uf.isBool ? 1 : 0}, 0 },`,
        );
      }
      lines.push(`};`);
    }
    lines.push(`static const char verin_gpu_wgsl_${d.id}[] = ${cEscapeString(d.wgsl)};`);
    lines.push(``);
  }

  lines.push(`const uint32_t verin_gpu_kernel_count = ${descs.length}u;`);
  lines.push(`const VerinGpuKernelDesc verin_gpu_kernels[${Math.max(1, descs.length)}] = {`);
  if (descs.length === 0) {
    lines.push(`  { 0 }`);
  } else {
    for (const d of descs) {
      const bufsRef = d.bindings.length > 0 ? `verin_gpu_bufs_${d.id}` : `NULL`;
      const uBinding = d.uniforms ? `${d.uniforms.binding}u` : `0xFFFFFFFFu`;
      const uBytes = d.uniforms ? `${d.uniforms.byteLength}u` : `0u`;
      const uCount = d.uniforms ? `${d.uniforms.fields.length}u` : `0u`;
      const uRef = d.uniforms && d.uniforms.fields.length > 0 ? `verin_gpu_ufields_${d.id}` : `NULL`;
      lines.push(
        `  { ${cEscapeString(d.name)}, verin_gpu_wgsl_${d.id}, ${d.workgroupSize[0]}u, ${d.workgroupSize[1]}u, ${d.workgroupSize[2]}u, ${d.gpuThreshold}u, ${d.bindings.length}u, ${bufsRef}, ${uBinding}, ${uBytes}, ${uCount}, ${uRef} },`,
      );
    }
  }
  lines.push(`};`);
  lines.push(``);
  return lines.join("\n");
}

export function buildNativeBinary(checked: CheckedProgram, options: NativeBuildOptions): NativeBuildResult {
  const tc = detectLlvmToolchain();
  if (!tc.available || !tc.clangPath) {
    throw new Error(
      `LLVM/clang toolchain not found on PATH.\nInstall it with:\n  ${tc.installHint}\n(Or use \`--target llvm\` to emit textual .ll IR without clang installed.)`,
    );
  }

  const rtC = join(RUNTIME_DIR, "verin_rt.c");
  if (!existsSync(rtC)) {
    throw new Error(`Native runtime not found at ${rtC}`);
  }

  const preset = resolveBuildProfile(options.profile);
  const optLevel: NativeOptLevel = options.optLevel ?? preset.optLevel;
  const opt = `-${optLevel}`;
  const marchNative = options.arch === "portable" ? false : options.marchNative !== false;
  const march = marchNative ? ["-march=native"] : [];
  const effectiveSimdDispatch: "auto" | "off" =
    options.simdDispatch ?? (options.arch === "portable" ? "auto" : "off");
  const targetAttrs =
    !options.targetTriple && isOptBetEnabled("native_lto_target_attrs", true)
      ? probeNativeTargetAttrs(tc.clangPath, marchNative)
      : null;
  const detectedSimdTarget =
    options.simdTarget ??
    (targetAttrs?.targetFeatures.includes("+avx2")
      ? "avx2"
      : targetAttrs?.targetFeatures.includes("+ssse3")
        ? "ssse3"
        : targetAttrs && (targetAttrs.targetFeatures.includes("+neon") || /aarch64|arm64/.test(targetAttrs.triple))
          ? "neon"
          : "portable");
  const tf = targetAttrs?.targetFeatures ?? "";
  const isArm64Target = !!(targetAttrs && /aarch64|arm64/.test(targetAttrs.triple));
  const detectedCryptoTarget = options.cryptoTarget ?? {
    aesni: !isArm64Target && tf.includes("+aes"),
    pclmul: !isArm64Target && tf.includes("+pclmul"),
    armAes: isArm64Target && tf.includes("+aes"),
    armPmull: isArm64Target && (tf.includes("+pmull") || tf.includes("+aes")),
  };

  const effectiveGpuBackend = options.gpu ?? options.gpuBackend ?? "cpu";
  const ll = emitLlvm(checked, {
    ...options,
    gpuBackend: effectiveGpuBackend,
    simdTarget: detectedSimdTarget,
    cryptoTarget: detectedCryptoTarget,
    simdDispatch: effectiveSimdDispatch,
    mvArch: options.mvArch ?? (isArm64Target ? "arm64" : "x86_64"),
  });
  const hdr = emitCHeader(checked, options);
  if (options.headerOutPath) {
    writeFileSync(options.headerOutPath, hdr, "utf8");
  }

  const kind = options.kind ?? "shared";
  const ltoMode: LtoMode =
    kind === "static"
      ? "off"
      : options.lto !== undefined
        ? resolveLtoMode(options.lto, optLevel)
        : options.optLevel !== undefined
          ? resolveLtoMode(undefined, optLevel)
          : preset.lto;
  const hideRuntimeSymbols =
    kind === "shared" ? (options.hideRuntimeSymbols ?? preset.hideRuntimeSymbols) : false;
  const cacheDir = options.cacheDir ?? getDefaultRuntimeCacheDir();
  const noCache = options.noCache === true;
  const clangVersion = tc.clangVersion ?? "clang";

  const workDir = mkdtempSync(join(tmpdir(), "verin-llvm-"));
  try {
    const llPath = join(workDir, "module.ll");
    const hdrPath = join(workDir, "machine.h");
    const finalLl = targetAttrs ? stampNativeTargetAttrs(ll, targetAttrs) : ll;
    writeFileSync(llPath, finalLl, "utf8");
    writeFileSync(hdrPath, hdr, "utf8");

    let rtArtifactPath: string | undefined;
    let runtimeCacheHit = false;
    if (kind !== "object") {
      // Step 1: Fetch or compile C11 runtime artifact (.o for off/thin, .bc for full) from content-hashed cache.
      const rt = getOrBuildRuntimeArtifact({
        clangPath: tc.clangPath,
        clangVersion,
        rtC,
        optLevel,
        marchNative,
        fpic: kind === "shared" || kind === "static",
        hideVisibility: hideRuntimeSymbols,
        ltoMode,
        extraCFlags: options.extraCFlags ?? [],
        workDir,
        cacheDir,
        noCache,
        hasLld: tc.hasLld,
      });
      rtArtifactPath = rt.path;
      runtimeCacheHit = rt.cacheHit;
    }

const QUARANTINED_SYS_CAPS = new Set(["sys.ffi", "sys.mem", "sys.thread"]);

function collectExternLinkFlags(programs: Array<{ externFns?: Array<{ link?: { kind: "lib" | "framework" | "static"; name: string } }> }>): string[] {
  const flags: string[] = [];
  const seen = new Set<string>();
  for (const prog of programs) {
    for (const ef of prog.externFns ?? []) {
      const link = ef.link;
      if (!link) continue;
      const key = `${link.kind}:${link.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (link.kind === "lib") {
        if (link.name !== "c" && link.name !== "m") flags.push(`-l${link.name}`);
      } else if (link.kind === "framework") {
        if (process.platform === "darwin") flags.push("-framework", link.name);
      } else if (link.kind === "static") {
        if (link.name.endsWith(".a") || link.name.includes("/")) flags.push(link.name);
        else if (process.platform === "linux") flags.push(`-l:lib${link.name}.a`);
        else flags.push(`-l${link.name}`);
      }
    }
  }
  return flags;
}

    // Step 1b: Default-deny native POSIX & quarantined `sys.*` capability gate + link-time stripping.
    const allowSet = new Set(options.allowCapabilities ?? []);
    const declaredSys = (checked.manifest.capabilities ?? []).filter((c) => QUARANTINED_SYS_CAPS.has(c));
    const deniedSys = declaredSys.filter((c) => !allowSet.has(c));
    if (deniedSys.length > 0) {
      throw new Error(
        `Capability policy denied: native binary requires quarantined sys capability '${deniedSys.join("', '")}', ` +
          `which is denied by default. Grant explicitly via allowCapabilities (or --allow-cap ${deniedSys.join(",")}).`,
      );
    }
    const declaredPosix = (checked.manifest.capabilities ?? []).filter((c) => Object.hasOwn(NATIVE_POSIX_CAP_BITS, c));
    const deniedPosix = declaredPosix.filter((c) => !allowSet.has(c));
    if (deniedPosix.length > 0) {
      throw new Error(
        `Capability policy denied: native binary requires POSIX capability '${deniedPosix.join("', '")}', ` +
          `which is denied by default. Grant explicitly via allowCapabilities (or --allow-cap ${deniedPosix.join(",")}).`,
      );
    }
    const posixFlags: string[] = [];
    const posixSources: string[] = [];
    if (declaredPosix.length > 0 && kind !== "object") {
      let mask = 0;
      for (const cap of declaredPosix) {
        const spec = NATIVE_POSIX_CAP_BITS[cap]!;
        posixFlags.push(`-D${spec.macro}=1`);
        mask |= spec.bit;
      }
      posixFlags.push(`-DVERIN_POSIX_CAP_MASK=${mask}u`);
      posixSources.push(join(RUNTIME_DIR, "verin_posix.c"));
    }
    const needsPool = kind !== "object" && ll.includes("@verin_pool_");
    if (needsPool) {
      posixSources.push(join(RUNTIME_DIR, "verin_pool.c"));
    }
    const hasSysThread = declaredSys.includes("sys.thread");
    const needsSysRt =
      kind !== "object" && (declaredSys.includes("sys.ffi") || declaredSys.includes("sys.mem") || hasSysThread);
    if (needsSysRt) {
      posixFlags.push(`-DVERIN_SYS_THREAD=${hasSysThread ? 1 : 0}`);
      posixSources.push(join(RUNTIME_DIR, "verin_sys.c"));
    }
    const sysLinkFlags = collectExternLinkFlags([checked.program]);
    const needsNativeWebGpu =
      effectiveGpuBackend === "webgpu" &&
      kind !== "object" &&
      Boolean(checked.gpuMeta && checked.gpuMeta.kernels.length > 0);
    if (needsNativeWebGpu) {
      const gpuRegPath = join(workDir, "verin_gpu_registry.c");
      writeFileSync(gpuRegPath, emitNativeGpuRegistryC(checked), "utf8");
      posixSources.push(gpuRegPath, join(RUNTIME_DIR, "verin_gpu_webgpu.c"));
    }
    const poolLinkFlags = [
      ...(needsPool || (hasSysThread && process.platform !== "win32") ? ["-lpthread"] : []),
      ...(needsNativeWebGpu && process.platform === "linux" ? ["-ldl"] : []),
      ...sysLinkFlags,
    ];
    const hasSanitizer =
      (options.extraCFlags ?? []).some((f) => f.startsWith("-fsanitize=")) ||
      (options.extraLinkerFlags ?? []).some((f) => f.startsWith("-fsanitize="));

    // Step 1b: Optional 2-pass Auto-PGO (`--pgo`): instrument -> train on bench/views -> merge -> `-fprofile-use`
    let pgoApplied = false;
    let pgoProfileBytes: number | undefined;
    const pgoUseFlags: string[] = [];
    if (options.pgo && kind !== "object") {
      if (!tc.profdataPath) {
        throw new Error(`Auto-PGO (--pgo) requires 'llvm-profdata' on PATH.\nInstall with: ${tc.installHint}`);
      }
      const pgoDir = join(workDir, "pgo");
      mkdirSync(pgoDir, { recursive: true });
      const pgoIters = options.pgoIters ?? 200;

      // Build training program: synthesize __verin_bench_* views if bench blocks exist
      const benches = checked.program.benches ?? [];
      let trainChecked = checked;
      let trainViewNames: string[] = [];
      if (benches.length > 0) {
        const synViews = benches.map((b, idx) => {
          const body = [...b.body];
          const last = body[body.length - 1];
          if (!last || (last.kind !== "expr" && last.kind !== "return")) {
            body.push({ kind: "expr", expr: { kind: "int", value: 0, span: b.span }, span: b.span });
          }
          const vName = `__verin_bench_${idx}`;
          trainViewNames.push(vName);
          return { name: vName, params: [], body, span: b.span };
        });
        trainChecked = check({
          ...checked.program,
          views: [...checked.program.views, ...synViews],
        });
      } else {
        trainViewNames = (checked.manifest.views ?? []).filter((v) => v.params.length === 0).map((v) => v.name);
      }

      const rawTrainLl = emitLlvm(trainChecked, options);
      const trainLl = targetAttrs ? stampNativeTargetAttrs(rawTrainLl, targetAttrs) : rawTrainLl;
      const trainLlPath = join(pgoDir, "train.ll");
      const trainHdrPath = join(pgoDir, "machine.h");
      const trainDriverPath = join(pgoDir, "train_driver.c");
      const trainBinPath = join(pgoDir, "train_bin");
      writeFileSync(trainLlPath, trainLl, "utf8");
      writeFileSync(trainHdrPath, emitCHeader(trainChecked, { symbolPrefix: options.symbolPrefix }), "utf8");

      const pfx = normalizeSymbolPrefix(options.symbolPrefix);
      const viewMacroPrefix = `${pfx.toUpperCase()}VIEW_`;
      const evalCalls =
        trainViewNames.length > 0
          ? trainViewNames
              .map(
                (vn) => `  for (int i = 0; i < ${pgoIters}; i++) {
    verin_rt_reset_step(h);
    sink += (uint64_t)${pfx}machine_eval_view(m, ${viewMacroPrefix}${sanitizeCName(vn).toUpperCase()}, NULL, 0);
  }`,
              )
              .join("\n")
          : `  for (int i = 0; i < ${Math.min(pgoIters, 50)}; i++) {
    VerinMachine* tm = ${pfx}machine_new(50000000, 1);
    ${pfx}machine_start(tm);
    ${pfx}machine_free(tm);
  }`;

      const trainDriverC = `
#include <stdint.h>
#include <stddef.h>
#include "verin_rt.h"
#include "machine.h"
int main(void) {
  volatile uint64_t sink = 0;
  VerinMachine* m = ${pfx}machine_new(50000000, 1);
  ${pfx}machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
${evalCalls}
  (void)sink;
  ${pfx}machine_free(m);
  return 0;
}
`;
      writeFileSync(trainDriverPath, trainDriverC, "utf8");
      const rtC = join(RUNTIME_DIR, "verin_rt.c");
      const trainArgs: string[] = [
        "-O2",
        ...march,
        `-fprofile-generate=${pgoDir}`,
        "-Wno-override-module",
        `-I${RUNTIME_DIR}`,
        `-I${pgoDir}`,
        ...posixFlags,
        trainLlPath,
        rtC,
        ...posixSources,
        trainDriverPath,
        "-lm",
        ...poolLinkFlags,
        "-o",
        trainBinPath,
      ];
      execFileSync(tc.clangPath, trainArgs, { stdio: "pipe" });
      execFileSync(trainBinPath, {
        stdio: "pipe",
        env: { ...process.env, LLVM_PROFILE_FILE: join(pgoDir, "default_%m.profraw") },
      });
      const profraws = readdirSync(pgoDir)
        .filter((f) => f.endsWith(".profraw"))
        .map((f) => join(pgoDir, f));
      if (profraws.length > 0) {
        const mergedPath = join(pgoDir, "merged.profdata");
        execFileSync(tc.profdataPath, ["merge", "-output", mergedPath, ...profraws], { stdio: "pipe" });
        if (existsSync(mergedPath)) {
          pgoUseFlags.push(
            `-fprofile-use=${mergedPath}`,
            "-Wno-profile-instr-unprofiled",
            "-Wno-profile-instr-out-of-date",
          );
          pgoApplied = true;
          pgoProfileBytes = statSync(mergedPath).size;
        }
      }
    }

    // Step 2: Compile & link `.ll` (+ cached runtime + optional gated POSIX runtime + driver C) with selected LTO mode.
    const ltoLinkFlags: string[] =
      ltoMode === "full"
        ? ["-flto=full"]
        : ltoMode === "thin"
          ? ["-flto=thin"]
          : [];

    const thinCacheFlags: string[] = [];
    if (ltoMode === "thin" && kind !== "object" && !noCache && !pgoApplied) {
      const thinCacheDir = join(cacheDir, "thinlto");
      mkdirSync(thinCacheDir, { recursive: true });
      if (tc.hasLld && !hasSanitizer && process.platform === "linux") {
        thinCacheFlags.push(`-Wl,--thinlto-cache-dir=${thinCacheDir}`);
      } else if (process.platform === "darwin") {
        thinCacheFlags.push(`-Wl,-cache_path_lto,${thinCacheDir}`);
      }
    }

    const linkArgs: string[] = [
      opt,
      ...march,
      ...pgoUseFlags,
      ...(options.mode === "raw" ? ["-fno-math-errno"] : []),
      ...(kind !== "object" ? ltoLinkFlags : []),
      ...(tc.hasLld && kind !== "object" && !hasSanitizer ? ["-fuse-ld=lld"] : []),
      ...thinCacheFlags,
      "-Wno-override-module",
    ];

    let moduleCacheHit = false;
    if (kind === "object") {
      const modArt = getOrBuildModuleArtifact({
        clangPath: tc.clangPath,
        clangVersion,
        llContent: ll,
        llPath,
        optLevel,
        marchNative,
        fpic: (options.extraCFlags ?? []).includes("-fPIC"),
        ltoMode: "off",
        noMathErrno: options.mode === "raw",
        extraCFlags: options.extraCFlags ?? [],
        workDir,
        cacheDir,
        noCache,
        hasLld: tc.hasLld,
      });
      moduleCacheHit = modArt.cacheHit;
      copyFileSync(modArt.path, options.outPath);
    } else if (kind === "static") {
      let modObj: string;
      if (!pgoApplied) {
        const modArt = getOrBuildModuleArtifact({
          clangPath: tc.clangPath,
          clangVersion,
          llContent: ll,
          llPath,
          optLevel,
          marchNative,
          fpic: true,
          ltoMode: "off",
          noMathErrno: options.mode === "raw",
          extraCFlags: options.extraCFlags ?? [],
          workDir,
          cacheDir,
          noCache,
          hasLld: tc.hasLld,
        });
        modObj = modArt.path;
        moduleCacheHit = modArt.cacheHit;
      } else {
        modObj = join(workDir, "module.o");
        execFileSync(
          tc.clangPath,
          [opt, ...march, ...pgoUseFlags, ...(options.mode === "raw" ? ["-fno-math-errno"] : []), "-Wno-override-module", "-c", "-fPIC", ...(options.extraCFlags ?? []), llPath, "-o", modObj],
          { stdio: "pipe" },
        );
      }
      const archiveObjs = [modObj, rtArtifactPath!];
      for (let pi = 0; pi < posixSources.length; pi++) {
        const po = join(workDir, `posix_${pi}.o`);
        execFileSync(
          tc.clangPath,
          [opt, ...march, "-c", "-fPIC", `-I${RUNTIME_DIR}`, ...posixFlags, ...(options.extraCFlags ?? []), posixSources[pi]!, "-o", po],
          { stdio: "pipe" },
        );
        archiveObjs.push(po);
      }
      rmSync(options.outPath, { force: true });
      execFileSync("ar", ["rcs", options.outPath, ...archiveObjs], { stdio: "pipe" });
    } else if (kind === "shared") {
      let modInput = llPath;
      if (!pgoApplied && !hasSanitizer) {
        const modArt = getOrBuildModuleArtifact({
          clangPath: tc.clangPath,
          clangVersion,
          llContent: ll,
          llPath,
          optLevel,
          marchNative,
          fpic: true,
          ltoMode,
          noMathErrno: options.mode === "raw",
          extraCFlags: options.extraCFlags ?? [],
          workDir,
          cacheDir,
          noCache,
          hasLld: tc.hasLld,
        });
        modInput = modArt.path;
        moduleCacheHit = modArt.cacheHit;
      }
      linkArgs.push(
        "-shared",
        "-fPIC",
        ...(posixSources.length > 0 ? [`-I${RUNTIME_DIR}`, ...posixFlags] : []),
        ...(options.extraCFlags ?? []),
        modInput,
        rtArtifactPath!,
        ...posixSources,
        "-lm",
        ...poolLinkFlags,
        ...(options.extraLinkerFlags ?? []),
        "-o",
        options.outPath,
      );
      execFileSync(tc.clangPath, linkArgs, { stdio: "pipe" });
    } else {
      const driverPath = join(workDir, "driver.c");
      const driverSrc =
        options.driverCSource ??
        (kind === "app" ? emitNativeAppDriverC(checked, allowSet.has("fs"), allowSet.has("net")) : emitNativeCliDriverC(checked));
      writeFileSync(driverPath, driverSrc, "utf8");
      let modInput = llPath;
      if (!pgoApplied && !hasSanitizer) {
        const modArt = getOrBuildModuleArtifact({
          clangPath: tc.clangPath,
          clangVersion,
          llContent: ll,
          llPath,
          optLevel,
          marchNative,
          fpic: false,
          ltoMode,
          noMathErrno: options.mode === "raw",
          extraCFlags: options.extraCFlags ?? [],
          workDir,
          cacheDir,
          noCache,
          hasLld: tc.hasLld,
        });
        modInput = modArt.path;
        moduleCacheHit = modArt.cacheHit;
      }
      linkArgs.push(
        `-I${RUNTIME_DIR}`,
        `-I${workDir}`,
        ...posixFlags,
        ...(options.extraCFlags ?? []),
        modInput,
        rtArtifactPath!,
        ...posixSources,
        driverPath,
        "-lm",
        ...poolLinkFlags,
        ...(options.extraLinkerFlags ?? []),
        "-o",
        options.outPath,
      );
      execFileSync(tc.clangPath, linkArgs, { stdio: "pipe" });
    }

    return {
      outPath: options.outPath,
      headerPath: options.headerOutPath,
      llBytes: Buffer.byteLength(ll, "utf8"),
      clangVersion,
      lto: ltoMode,
      optLevel,
      hideRuntimeSymbols,
      runtimeCacheHit,
      runtimeCachePath: !noCache ? rtArtifactPath : undefined,
      moduleCacheHit,
      ...(pgoApplied ? { pgoApplied, pgoProfileBytes } : {}),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export interface NativeBundleModule {
  checked: CheckedProgram;
  /** C symbol prefix for this module (e.g. `"cow_mm_"` or `"fleet_"`). */
  prefix?: string;
  /** Alias for `prefix` (matches `EmitLlvmOptions.symbolPrefix`). */
  symbolPrefix?: string;
  /** Optional individual `.h` output path for this module. */
  headerOutPath?: string;
}

export interface NativeBundleOptions extends Omit<NativeBuildOptions, "symbolPrefix" | "driverCSource" | "kind"> {
  /** Output kind: `"static"` (`.a` archive) or `"shared"` (`.so`/`.dylib`). Auto-inferred from `outPath` if omitted. */
  kind?: "static" | "shared";
}

export interface NativeBundleResult extends NativeBuildResult {
  modules: Array<{ prefix: string; llBytes: number; headerPath?: string }>;
}

/**
 * Compiles multiple Verin statechart modules with distinct C symbol prefixes into a single
 * static archive (`.a`) or shared library (`.so`/`.dylib`) sharing ONE copy of `verin_rt.c`.
 */
export function buildNativeBundle(
  modules: NativeBundleModule[],
  options: NativeBundleOptions,
): NativeBundleResult {
  if (modules.length === 0) {
    throw new Error("buildNativeBundle requires at least one module");
  }
  const tc = detectLlvmToolchain();
  if (!tc.available || !tc.clangPath) {
    throw new Error(`LLVM/clang toolchain not found on PATH.\nInstall it with:\n  ${tc.installHint}`);
  }
  const rtC = join(RUNTIME_DIR, "verin_rt.c");
  if (!existsSync(rtC)) {
    throw new Error(`Native runtime not found at ${rtC}`);
  }

  const seenPrefixes = new Set<string>();
  const normModules = modules.map((m) => {
    const pfx = normalizeSymbolPrefix(m.prefix ?? m.symbolPrefix);
    if (seenPrefixes.has(pfx)) {
      throw new Error(`Duplicate symbol prefix '${pfx}' in native bundle; each module needs a distinct prefix.`);
    }
    seenPrefixes.add(pfx);
    return { ...m, prefix: pfx };
  });

  const kind: "static" | "shared" =
    options.kind ?? (options.outPath.endsWith(".a") ? "static" : "shared");
  const preset = resolveBuildProfile(options.profile);
  const optLevel: NativeOptLevel = options.optLevel ?? preset.optLevel;
  const opt = `-${optLevel}`;
  const marchNative = options.marchNative !== false;
  const march = marchNative ? ["-march=native"] : [];
  const ltoMode: LtoMode =
    kind === "static"
      ? "off"
      : options.lto !== undefined
        ? resolveLtoMode(options.lto, optLevel)
        : options.optLevel !== undefined
          ? resolveLtoMode(undefined, optLevel)
          : preset.lto;
  const hideRuntimeSymbols =
    kind === "shared" ? (options.hideRuntimeSymbols ?? preset.hideRuntimeSymbols) : false;
  const cacheDir = options.cacheDir ?? getDefaultRuntimeCacheDir();
  const noCache = options.noCache === true;
  const clangVersion = tc.clangVersion ?? "clang";

  const allowSet = new Set(options.allowCapabilities ?? []);
  const declaredSysSet = new Set<string>();
  const declaredPosixSet = new Set<string>();
  for (const mod of normModules) {
    for (const c of mod.checked.manifest.capabilities ?? []) {
      if (c === "sys.ffi" || c === "sys.mem" || c === "sys.thread") declaredSysSet.add(c);
      if (Object.hasOwn(NATIVE_POSIX_CAP_BITS, c)) declaredPosixSet.add(c);
    }
  }
  const declaredSys = [...declaredSysSet];
  const deniedSys = declaredSys.filter((c) => !allowSet.has(c));
  if (deniedSys.length > 0) {
    throw new Error(
      `Capability policy denied: native bundle requires quarantined sys capability '${deniedSys.join("', '")}', ` +
        `which is denied by default. Grant explicitly via allowCapabilities (or --allow-cap ${deniedSys.join(",")}).`,
    );
  }
  const declaredPosix = [...declaredPosixSet];
  const deniedPosix = declaredPosix.filter((c) => !allowSet.has(c));
  if (deniedPosix.length > 0) {
    throw new Error(
      `Capability policy denied: native bundle requires POSIX capability '${deniedPosix.join("', '")}', ` +
        `which is denied by default. Grant explicitly via allowCapabilities (or --allow-cap ${deniedPosix.join(",")}).`,
    );
  }

  const workDir = mkdtempSync(join(tmpdir(), "verin-llvm-bundle-"));
  try {
    const targetAttrs =
      !options.targetTriple && isOptBetEnabled("native_lto_target_attrs", true)
        ? probeNativeTargetAttrs(tc.clangPath, marchNative)
        : null;

    const rt = getOrBuildRuntimeArtifact({
      clangPath: tc.clangPath,
      clangVersion,
      rtC,
      optLevel,
      marchNative,
      fpic: true,
      hideVisibility: hideRuntimeSymbols,
      ltoMode,
      extraCFlags: options.extraCFlags ?? [],
      workDir,
      cacheDir,
      noCache,
    });

    const posixFlags: string[] = [];
    const posixSources: string[] = [];
    if (declaredPosix.length > 0) {
      let mask = 0;
      for (const cap of declaredPosix) {
        const spec = NATIVE_POSIX_CAP_BITS[cap]!;
        posixFlags.push(`-D${spec.macro}=1`);
        mask |= spec.bit;
      }
      posixFlags.push(`-DVERIN_POSIX_CAP_MASK=${mask}u`);
      posixSources.push(join(RUNTIME_DIR, "verin_posix.c"));
    }
    const hasSysThread = declaredSys.includes("sys.thread");
    if (declaredSys.includes("sys.ffi") || declaredSys.includes("sys.mem") || hasSysThread) {
      posixFlags.push(`-DVERIN_SYS_THREAD=${hasSysThread ? 1 : 0}`);
      posixSources.push(join(RUNTIME_DIR, "verin_sys.c"));
    }

    const llPaths: string[] = [];
    const llContents: string[] = [];
    const combinedHeaders: string[] = [];
    const modResults: Array<{ prefix: string; llBytes: number; headerPath?: string }> = [];
    let totalLlBytes = 0;

    for (let i = 0; i < normModules.length; i++) {
      const mod = normModules[i]!;
      const modOpts: EmitLlvmOptions = { ...options, symbolPrefix: mod.prefix };
      let ll = emitLlvm(mod.checked, modOpts);
      if (targetAttrs) ll = stampNativeTargetAttrs(ll, targetAttrs);
      const llPath = join(workDir, `mod_${i}_${mod.prefix.replace(/_+$/, "")}.ll`);
      writeFileSync(llPath, ll, "utf8");
      llPaths.push(llPath);
      llContents.push(ll);
      const llBytes = Buffer.byteLength(ll, "utf8");
      totalLlBytes += llBytes;

      const hdr = emitCHeader(mod.checked, modOpts);
      if (mod.headerOutPath) writeFileSync(mod.headerOutPath, hdr, "utf8");
      if (options.headerOutPath) combinedHeaders.push(hdr);
      modResults.push({ prefix: mod.prefix, llBytes, headerPath: mod.headerOutPath });
    }

    if (options.headerOutPath) {
      writeFileSync(options.headerOutPath, combinedHeaders.join("\n"), "utf8");
    }

    let allBundleModsHit = llPaths.length > 0;
    if (kind === "static") {
      const archiveObjs: string[] = [];
      for (let i = 0; i < llPaths.length; i++) {
        const modArt = getOrBuildModuleArtifact({
          clangPath: tc.clangPath,
          clangVersion,
          llContent: llContents[i]!,
          llPath: llPaths[i]!,
          optLevel,
          marchNative,
          fpic: true,
          ltoMode: "off",
          noMathErrno: options.mode === "raw",
          extraCFlags: options.extraCFlags ?? [],
          workDir,
          cacheDir,
          noCache,
          hasLld: tc.hasLld,
        });
        if (!modArt.cacheHit) allBundleModsHit = false;
        archiveObjs.push(modArt.path);
      }
      archiveObjs.push(rt.path);
      for (let pi = 0; pi < posixSources.length; pi++) {
        const po = join(workDir, `posix_${pi}.o`);
        execFileSync(
          tc.clangPath,
          [opt, ...march, "-c", "-fPIC", `-I${RUNTIME_DIR}`, ...posixFlags, ...(options.extraCFlags ?? []), posixSources[pi]!, "-o", po],
          { stdio: "pipe" },
        );
        archiveObjs.push(po);
      }
      rmSync(options.outPath, { force: true });
      execFileSync("ar", ["rcs", options.outPath, ...archiveObjs], { stdio: "pipe" });
    } else {
      const modInputs: string[] = [];
      for (let i = 0; i < llPaths.length; i++) {
        const modArt = getOrBuildModuleArtifact({
          clangPath: tc.clangPath,
          clangVersion,
          llContent: llContents[i]!,
          llPath: llPaths[i]!,
          optLevel,
          marchNative,
          fpic: true,
          ltoMode,
          noMathErrno: options.mode === "raw",
          extraCFlags: options.extraCFlags ?? [],
          workDir,
          cacheDir,
          noCache,
          hasLld: tc.hasLld,
        });
        if (!modArt.cacheHit) allBundleModsHit = false;
        modInputs.push(modArt.path);
      }
      const ltoLinkFlags: string[] =
        ltoMode === "full" ? ["-flto=full"] : ltoMode === "thin" ? ["-flto=thin"] : [];
      const linkArgs: string[] = [
        opt,
        ...march,
        ...(options.mode === "raw" ? ["-fno-math-errno"] : []),
        ...ltoLinkFlags,
        ...(tc.hasLld ? ["-fuse-ld=lld"] : []),
        "-Wno-override-module",
        "-shared",
        "-fPIC",
        ...(posixSources.length > 0 ? [`-I${RUNTIME_DIR}`, ...posixFlags] : []),
        ...(options.extraCFlags ?? []),
        ...modInputs,
        rt.path,
        ...posixSources,
        "-lm",
        ...(options.extraLinkerFlags ?? []),
        "-o",
        options.outPath,
      ];
      execFileSync(tc.clangPath, linkArgs, { stdio: "pipe" });
    }

    return {
      outPath: options.outPath,
      headerPath: options.headerOutPath,
      llBytes: totalLlBytes,
      clangVersion,
      lto: ltoMode,
      optLevel,
      hideRuntimeSymbols,
      runtimeCacheHit: rt.cacheHit,
      runtimeCachePath: !noCache ? rt.path : undefined,
      moduleCacheHit: allBundleModsHit,
      modules: modResults,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
