#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  buildNativeBinary,
  compile,
  createWasmRtMachine,
  detectLlvmToolchain,
  evalView,
  initMachine,
} from "../src/index.ts";
import {
  globMatch,
  ipCidrHas,
  ipIsLoopback,
  ipIsPrivate,
  pathBase,
  pathDir,
  pathExt,
  pathJoin,
  pathNorm,
} from "../src/s2-stdlib.ts";

const ROOT = resolve(import.meta.dirname, "..");

const PATH_CASES = [
  "/a/b/../c/./d//e.tar.gz",
  "src/foo/../bar/baz.verin",
  "/",
  "///a///b///",
  "../a/b/..",
  ".",
  "a/b/c/",
  "/usr/local/bin/verin",
  ".hidden",
  "file.min.js",
];

const IP_CIDR_CASES: Array<[string, string]> = [
  ["10.0.0.0/8", "10.24.5.9"],
  ["10.0.0.0/8", "192.168.1.1"],
  ["192.168.1.0/24", "192.168.1.254"],
  ["192.168.1.0/24", "192.168.2.1"],
  ["172.16.0.0/12", "172.31.255.255"],
  ["172.16.0.0/12", "172.32.0.1"],
  ["0.0.0.0/0", "203.0.113.42"],
  ["203.0.113.42/32", "203.0.113.42"],
  ["2001:db8::/32", "2001:db8:85a3::8a2e:370:7334"],
  ["2001:db8::/32", "2001:db9::1"],
  ["fc00::/7", "fd12:3456:789a::1"],
  ["::1/128", "::1"],
];

const IP_ADDR_CASES = [
  "127.0.0.1", "10.0.0.1", "172.20.1.5", "192.168.0.1", "8.8.8.8",
  "::1", "fe80::1", "fd00::abcd", "2001:4860:4860::8888", "invalid.ip",
];

const GLOB_CASES: Array<[string, string]> = [
  ["src/index.ts", "src/index.ts"],
  ["src/index.ts", "src/other.ts"],
  ["*.verin", "main.verin"],
  ["*.verin", "dir/main.verin"],
  ["src/**", "src/a/b/c.ts"],
  ["src/**", "lib/a.ts"],
  ["**/*.test.ts", "test/a/b/foo.test.ts"],
  ["**/*.test.ts", "foo.test.ts"],
  ["**/node_modules/**", "a/b/node_modules/pkg/index.js"],
  ["src/[a-z]*.verin", "src/parser.verin"],
  ["src/[!0-9]?.verin", "src/ab.verin"],
  ["a/**/b/**/c.txt", "a/x/y/b/z/c.txt"],
];

// Build 2 Verin programs:
//   (A) Built-in C/TS stdlib (`path.*`, `ip.*`, `glob.match`)
//   (B) Pure single-source `.verin` stdlib (`packages/std/path.verin`, `ip.verin`, `glob.verin`)
const builtinBenchSrc = `
var acc: int = 0
view pathNormV(p: str): str { return path.norm(p) }
view pathJoinV(a: str, b: str): str { return path.join(a, b) }
view pathDirV(p: str): str { return path.dir(p) }
view pathBaseV(p: str): str { return path.base(p) }
view pathExtV(p: str): str { return path.ext(p) }
view ipCidrV(c: str, a: str): bool { return ip.cidr.has(c, a) }
view ipLoopV(a: str): bool { return ip.is.loopback(a) }
view ipPrivV(a: str): bool { return ip.is.private(a) }
view globV(p: str, t: str): bool { return glob.match(p, t) }

view benchPath(iters: int): int {
  h = 0
  for i in 0..iters {
    n1 = path.norm("/a/b/../c/./d//e.tar.gz")
    n2 = path.join("/var/lib", "../etc/verin/config.json")
    d1 = path.dir("/usr/local/bin/verin")
    b1 = path.base("/usr/local/bin/verin")
    e1 = path.ext("/a/b/file.min.js")
    h += n1.len + n2.len + d1.len + b1.len + e1.len
  }
  return h
}

view benchIp(iters: int): int {
  h = 0
  for i in 0..iters {
    if ip.cidr.has("10.0.0.0/8", "10.24.5.9") { h += 1 }
    if ip.cidr.has("192.168.1.0/24", "192.168.2.1") { h += 1 }
    if ip.cidr.has("2001:db8::/32", "2001:db8:85a3::8a2e:370:7334") { h += 1 }
    if ip.is.loopback("127.0.0.1") { h += 1 }
    if ip.is.private("172.20.1.5") { h += 1 }
  }
  return h
}

view benchGlob(iters: int): int {
  var h = 0
  for i in 0..iters {
    if glob.match("*.verin", "main.verin") { h += 1 }
    if glob.match("src/**", "src/a/b/c.ts") { h += 1 }
    if glob.match("**/*.test.ts", "test/a/b/foo.test.ts") { h += 1 }
    if glob.match("**/node_modules/**", "a/b/node_modules/pkg/index.js") { h += 1 }
    if glob.match("src/[a-z]*.verin", "src/parser.verin") { h += 1 }
  }
  return h
}

state s { on noop { acc += 1 } }
`;

const verinStdBenchSrc = `
use std/path as spath
use std/ip as sip
use std/glob as sglob

var acc: int = 0
view pathNormV(p: str): str { return spath.norm(p) }
view pathJoinV(a: str, b: str): str { return spath.join(a, b) }
view pathDirV(p: str): str { return spath.dir(p) }
view pathBaseV(p: str): str { return spath.base(p) }
view pathExtV(p: str): str { return spath.ext(p) }
view ipCidrV(c: str, a: str): bool { return sip.cidrHas(c, a) }
view ipLoopV(a: str): bool { return sip.isLoopback(a) }
view ipPrivV(a: str): bool { return sip.isPrivate(a) }
view globV(p: str, t: str): bool { return sglob.match(p, t) }

view benchPath(iters: int): int {
  h = 0
  for i in 0..iters {
    n1 = spath.norm("/a/b/../c/./d//e.tar.gz")
    n2 = spath.join("/var/lib", "../etc/verin/config.json")
    d1 = spath.dir("/usr/local/bin/verin")
    b1 = spath.base("/usr/local/bin/verin")
    e1 = spath.ext("/a/b/file.min.js")
    h += n1.len + n2.len + d1.len + b1.len + e1.len
  }
  return h
}

view benchIp(iters: int): int {
  var h = 0
  for i in 0..iters {
    if sip.cidrHas("10.0.0.0/8", "10.24.5.9") { h += 1 }
    if sip.cidrHas("192.168.1.0/24", "192.168.2.1") { h += 1 }
    if sip.cidrHas("2001:db8::/32", "2001:db8:85a3::8a2e:370:7334") { h += 1 }
    if sip.isLoopback("127.0.0.1") { h += 1 }
    if sip.isPrivate("172.20.1.5") { h += 1 }
  }
  return h
}

view benchGlob(iters: int): int {
  var h = 0
  for i in 0..iters {
    if sglob.match("*.verin", "main.verin") { h += 1 }
    if sglob.match("src/**", "src/a/b/c.ts") { h += 1 }
    if sglob.match("**/*.test.ts", "test/a/b/foo.test.ts") { h += 1 }
    if sglob.match("**/node_modules/**", "a/b/node_modules/pkg/index.js") { h += 1 }
    if sglob.match("src/[a-z]*.verin", "src/parser.verin") { h += 1 }
  }
  return h
}

state s { on noop { acc += 1 } }
`;

console.log("=== 1. Parity Check: TS vs Verin packages/std/*.verin ===");
const compiledVerinSafe = compile(verinStdBenchSrc, { baseDir: ROOT, mode: "safe" });
const snapV = initMachine(compiledVerinSafe.wasm).snapshot;

for (const p of PATH_CASES) {
  assert.equal(evalView(compiledVerinSafe.wasm, snapV, "pathNormV", [p]), pathNorm(p), `norm(${p})`);
  assert.equal(evalView(compiledVerinSafe.wasm, snapV, "pathJoinV", ["/root", p]), pathJoin("/root", p), `join(${p})`);
  assert.equal(evalView(compiledVerinSafe.wasm, snapV, "pathDirV", [p]), pathDir(p), `dir(${p})`);
  assert.equal(evalView(compiledVerinSafe.wasm, snapV, "pathBaseV", [p]), pathBase(p), `base(${p})`);
  assert.equal(evalView(compiledVerinSafe.wasm, snapV, "pathExtV", [p]), pathExt(p), `ext(${p})`);
}
for (const [c, a] of IP_CIDR_CASES) {
  assert.equal(evalView(compiledVerinSafe.wasm, snapV, "ipCidrV", [c, a]), ipCidrHas(c, a), `cidrHas(${c}, ${a})`);
}
for (const a of IP_ADDR_CASES) {
  assert.equal(evalView(compiledVerinSafe.wasm, snapV, "ipLoopV", [a]), ipIsLoopback(a), `isLoopback(${a})`);
  assert.equal(evalView(compiledVerinSafe.wasm, snapV, "ipPrivV", [a]), ipIsPrivate(a), `isPrivate(${a})`);
}
for (const [pat, txt] of GLOB_CASES) {
  assert.equal(evalView(compiledVerinSafe.wasm, snapV, "globV", [pat, txt]), globMatch(pat, txt), `glob(${pat}, ${txt})`);
}
console.log("  100% parity passed across all path, ip, and glob test vectors!\n");

// Benchmark 1: Pure TS (V8)
const ITERS = 20000;
function benchTs(fn: (n: number) => number): { ms: number; sum: number } {
  fn(2000); // warmup
  const t0 = performance.now();
  const sum = fn(ITERS);
  return { ms: performance.now() - t0, sum };
}

const tsPath = benchTs((n) => {
  let h = 0;
  for (let i = 0; i < n; i++) {
    h += pathNorm("/a/b/../c/./d//e.tar.gz").length
      + pathJoin("/var/lib", "../etc/verin/config.json").length
      + pathDir("/usr/local/bin/verin").length
      + pathBase("/usr/local/bin/verin").length
      + pathExt("/a/b/file.min.js").length;
  }
  return h;
});
const tsIp = benchTs((n) => {
  let h = 0;
  for (let i = 0; i < n; i++) {
    if (ipCidrHas("10.0.0.0/8", "10.24.5.9")) h++;
    if (ipCidrHas("192.168.1.0/24", "192.168.2.1")) h++;
    if (ipCidrHas("2001:db8::/32", "2001:db8:85a3::8a2e:370:7334")) h++;
    if (ipIsLoopback("127.0.0.1")) h++;
    if (ipIsPrivate("172.20.1.5")) h++;
  }
  return h;
});
const tsGlob = benchTs((n) => {
  let h = 0;
  for (let i = 0; i < n; i++) {
    if (globMatch("*.verin", "main.verin")) h++;
    if (globMatch("src/**", "src/a/b/c.ts")) h++;
    if (globMatch("**/*.test.ts", "test/a/b/foo.test.ts")) h++;
    if (globMatch("**/node_modules/**", "a/b/node_modules/pkg/index.js")) h++;
    if (globMatch("src/[a-z]*.verin", "src/parser.verin")) h++;
  }
  return h;
});

// Benchmark 2: Fast wasm-rt (Built-in C vs Pure Verin)
const builtinFast = compile(builtinBenchSrc, { baseDir: ROOT, mode: "fast", runtime: "wasm-rt", fuelMetering: "loops" });
const verinFast = compile(verinStdBenchSrc, { baseDir: ROOT, mode: "fast", runtime: "wasm-rt", fuelMetering: "loops" });

function benchWasmRt(wasm: Uint8Array, viewName: string): { ms: number; sum: number } {
  const m = createWasmRtMachine(wasm, { fuel: 50_000_000 });
  try {
    m.view(viewName, 100); // warmup
    const t0 = performance.now();
    let sum = 0;
    const chunk = 200;
    for (let k = 0; k < ITERS / chunk; k++) {
      sum += Number(m.view(viewName, chunk));
    }
    return { ms: performance.now() - t0, sum };
  } finally {
    (m as any).destroy?.();
  }
}

const wBuiltinPath = benchWasmRt(builtinFast.wasm, "benchPath");
const wBuiltinIp = benchWasmRt(builtinFast.wasm, "benchIp");
const wBuiltinGlob = benchWasmRt(builtinFast.wasm, "benchGlob");

const wVerinPath = benchWasmRt(verinFast.wasm, "benchPath");
const wVerinIp = benchWasmRt(verinFast.wasm, "benchIp");
const wVerinGlob = benchWasmRt(verinFast.wasm, "benchGlob");

assert.equal(wBuiltinPath.sum, tsPath.sum);
assert.equal(wVerinPath.sum, tsPath.sum);
assert.equal(wBuiltinIp.sum, tsIp.sum);
assert.equal(wVerinIp.sum, tsIp.sum);
assert.equal(wBuiltinGlob.sum, tsGlob.sum);
assert.equal(wVerinGlob.sum, tsGlob.sum);

// Benchmark 3: LLVM Native O3 (Built-in C vs Pure Verin)
const tc = detectLlvmToolchain();
const dir = mkdtempSync(join(tmpdir(), "verin-stdlib-bench-"));
function benchNative(src: string, label: string, fuelMetering: "full" | "loops" | "off" = "loops"): { pathMs: number; ipMs: number; globMs: number } {
  const { checked } = compile(src, { baseDir: ROOT, mode: "fast", fuelMetering });
  const libPath = join(dir, `lib${label}.a`);
  const hdrPath = join(dir, `${label}.h`);
  buildNativeBinary(checked, {
    outPath: libPath,
    headerOutPath: hdrPath,
    kind: "static",
    optLevel: "O3",
    lto: "off",
    noCache: true,
    mode: "fast",
    fuelMetering,
  });
  const cPath = join(dir, `${label}.c`);
  const binPath = join(dir, label);
  writeFileSync(
    cPath,
    `
#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <time.h>
#include "verin_rt.h"
#include "${label}.h"

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

int main(void) {
  VerinMachine* m = verin_machine_new(1000000000, 1);
  verin_machine_start(m);
  const int CHUNK = 200;
  const int REPS = ${ITERS} / CHUNK;

  (void)verin_view_benchPath(m, CHUNK);
  verin_rt_reset_step((VerinRtHeader*)m);
  double t0 = now_ms();
  double s1 = 0;
  for (int r = 0; r < REPS; r++) {
    s1 += verin_view_benchPath(m, CHUNK);
    verin_rt_reset_step((VerinRtHeader*)m);
  }
  double t1 = now_ms();

  (void)verin_view_benchIp(m, CHUNK);
  verin_rt_reset_step((VerinRtHeader*)m);
  double t2 = now_ms();
  double s2 = 0;
  for (int r = 0; r < REPS; r++) {
    s2 += verin_view_benchIp(m, CHUNK);
    verin_rt_reset_step((VerinRtHeader*)m);
  }
  double t3 = now_ms();

  (void)verin_view_benchGlob(m, CHUNK);
  verin_rt_reset_step((VerinRtHeader*)m);
  double t4 = now_ms();
  double s3 = 0;
  for (int r = 0; r < REPS; r++) {
    s3 += verin_view_benchGlob(m, CHUNK);
    verin_rt_reset_step((VerinRtHeader*)m);
  }
  double t5 = now_ms();

  printf("%.3f %.3f %.3f %.0f %.0f %.0f\\n", t1 - t0, t3 - t2, t5 - t4, s1, s2, s3);
  verin_machine_free(m);
  return 0;
}
`,
    "utf8",
  );
  execFileSync(tc.clangPath!, ["-O3", `-I${resolve(ROOT, "runtime")}`, `-I${dir}`, cPath, libPath, "-lm", "-o", binPath]);
  const out = execFileSync(binPath, { encoding: "utf8" }).trim().split(/\s+/).map(Number);
  assert.equal(out[3], tsPath.sum);
  assert.equal(out[4], tsIp.sum);
  assert.equal(out[5], tsGlob.sum);
  return { pathMs: out[0]!, ipMs: out[1]!, globMs: out[2]! };
}

try {
  const nBuiltin = benchNative(builtinBenchSrc, "builtin");
  const nVerin = benchNative(verinStdBenchSrc, "verinstd");

  const fmt = (ms: number) => `${ms.toFixed(1)} ms (${((ms * 1e6) / (ITERS * 5)).toFixed(0)} ns/call)`;
  const ratio = (a: number, b: number) => `${(a / b).toFixed(2)}x`;

  console.log(`=== 2. Head-to-Head Performance (${ITERS.toLocaleString()} iters x 5 ops = ${(ITERS * 5).toLocaleString()} calls each) ===\n`);
  console.log("| Module | TS (V8) | C Builtin (LLVM) | Pure .verin (LLVM) | Pure .verin vs TS | Pure .verin vs C | C Builtin (wasm-rt) | Pure .verin (wasm-rt) |");
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- |");
  console.log(`| **path.*** | ${fmt(tsPath.ms)} | ${fmt(nBuiltin.pathMs)} | ${fmt(nVerin.pathMs)} | **${ratio(tsPath.ms, nVerin.pathMs)}** | ${ratio(nBuiltin.pathMs, nVerin.pathMs)} | ${fmt(wBuiltinPath.ms)} | ${fmt(wVerinPath.ms)} |`);
  console.log(`| **ip.* / cidr** | ${fmt(tsIp.ms)} | ${fmt(nBuiltin.ipMs)} | ${fmt(nVerin.ipMs)} | **${ratio(tsIp.ms, nVerin.ipMs)}** | ${ratio(nBuiltin.ipMs, nVerin.ipMs)} | ${fmt(wBuiltinIp.ms)} | ${fmt(wVerinIp.ms)} |`);
  console.log(`| **glob.match** | ${fmt(tsGlob.ms)} | ${fmt(nBuiltin.globMs)} | ${fmt(nVerin.globMs)} | **${ratio(tsGlob.ms, nVerin.globMs)}** | ${ratio(nBuiltin.globMs, nVerin.globMs)} | ${fmt(wBuiltinGlob.ms)} | ${fmt(wVerinGlob.ms)} |`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
