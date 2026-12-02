import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildIr,
  buildNativeBinary,
  buildWasmRtModule,
  compile,
  createLiveMachine,
  createWasmRtMachine,
  detectLlvmToolchain,
  emitCHeader,
  emitLlvm,
  emitWasmRt,
  formatIrSummary,
  generateNativeBindings,
  readManifest,
  resolveBuildProfile,
  resolveLtoMode,
} from "../src/index.ts";

const PORTS = [
  "gobreaker",
  "eventsource-parser",
  "node-retry",
  "cookie",
  "dotenv",
  "ini",
  "compare-versions",
  "quick-lru",
  "token-bucket",
  "redis-parser",
];

test("1. Mid-end IR (buildIr) lowers all 10 real-world ports with flat %MachineState structs & unboxed f64 root fields", () => {
  for (const name of PORTS) {
    const src = readFileSync(join(process.cwd(), "ports", `${name}.verin`), "utf8");
    const { checked } = compile(src, { baseDir: join(process.cwd(), "ports") });
    const ir = buildIr(checked, { mode: "fast" });
    assert.equal(ir.mode, "fast");
    assert.equal(ir.fuelMetering, "loops");
    assert.ok(ir.states.length > 0, `${name} should have states`);
    const summary = formatIrSummary(ir);
    assert.ok(summary.includes("%MachineState"), `${name} IR summary missing %MachineState`);
  }

  // Verify numeric unboxing on stateful hot ports
  const gbSrc = readFileSync(join(process.cwd(), "ports", "gobreaker.verin"), "utf8");
  const gbIr = buildIr(compile(gbSrc, { baseDir: join(process.cwd(), "ports") }).checked);
  assert.ok(gbIr.numericRootVars.has("generation"), "gobreaker.generation should be unboxed f64");
  assert.ok(gbIr.numericRootVars.has("requests"), "gobreaker.requests should be unboxed f64");
  assert.ok(gbIr.numericRootVars.has("consecutive_failures"), "gobreaker.consecutive_failures should be unboxed f64");

  const tbSrc = readFileSync(join(process.cwd(), "ports", "token-bucket.verin"), "utf8");
  const tbIr = buildIr(compile(tbSrc, { baseDir: join(process.cwd(), "ports") }).checked);
  assert.ok(tbIr.numericRootVars.has("content"), "token-bucket.content should be unboxed f64");
  assert.ok(tbIr.numericRootVars.has("accepted_count"), "token-bucket.accepted_count should be unboxed f64");
  assert.ok(tbIr.numericRootVars.has("rejected_count"), "token-bucket.rejected_count should be unboxed f64");
});

test("2. LLVM IR emitter produces well-formed opaque-pointer .ll & C header for all 10 ports (safe + fast modes)", () => {
  for (const name of PORTS) {
    const src = readFileSync(join(process.cwd(), "ports", `${name}.verin`), "utf8");
    const { checked } = compile(src, { baseDir: join(process.cwd(), "ports") });

    const llSafe = emitLlvm(checked, { mode: "safe" });
    const llFast = emitLlvm(checked, { mode: "fast" });
    const hdr = emitCHeader(checked, { symbolPrefix: name });

    // Core structural invariants of emitted LLVM IR
    for (const ll of [llSafe, llFast]) {
      assert.ok(ll.includes("%VerinRtHeader = type"), `${name}: missing %VerinRtHeader`);
      assert.ok(ll.includes("%MachineState = type"), `${name}: missing %MachineState`);
      assert.ok(ll.includes("define ptr @verin_machine_new("), `${name}: missing verin_machine_new`);
      assert.ok(ll.includes("define i32 @verin_machine_step_fast("), `${name}: missing verin_machine_step_fast`);
      assert.ok(ll.includes("define i64 @verin_machine_eval_view("), `${name}: missing verin_machine_eval_view`);
      const hasSafety = checked.program.invariants.length + checked.program.ensures.length > 0;
      if (hasSafety) {
        assert.ok(ll.includes("call void @verin_trap_invariant"), `${name}: missing cold invariant trap`);
      } else {
        assert.ok(!ll.includes("call void @verin_trap_invariant"), `${name}: zero-invariant machine should elide dead invariant trap`);
      }
      // Verify balanced function braces
      const opens = (ll.match(/^define /gm) ?? []).length;
      const closes = (ll.match(/^}$/gm) ?? []).length;
      assert.equal(opens, closes, `${name}: unbalanced LLVM function definitions (${opens} vs ${closes})`);
    }

    // Fast mode (loops-only fuel) emits fewer fuel checks than safe mode (full fuel)
    const safeFuelCalls = (llSafe.match(/@verin_trap_fuel/g) ?? []).length;
    const fastFuelCalls = (llFast.match(/@verin_trap_fuel/g) ?? []).length;
    assert.ok(fastFuelCalls <= safeFuelCalls, `${name}: fast mode should emit <= fuel checks than safe mode`);

    // Header exports matching IDs (default verin_ prefix + custom --prefix)
    const defaultHdr = emitCHeader(checked);
    assert.ok(defaultHdr.includes("verin_machine_step_fast"), `${name}: header missing verin_machine_step_fast`);
    assert.ok(defaultHdr.includes("#define VERIN_STATE_"), `${name}: header missing state ID defines`);
    const pfx = name.replace(/[^a-zA-Z0-9_]/g, "_") + "_";
    assert.ok(hdr.includes(`${pfx}machine_step_fast`), `${name}: prefixed header missing ${pfx}machine_step_fast`);
    assert.ok(hdr.includes(`#define ${pfx.toUpperCase()}STATE_`), `${name}: prefixed header missing state ID defines`);
  }
});

test("3. CLI `statescript compile --target llvm --emit-header` emits .ll and .h files", () => {
  const dir = mkdtempSync(join(tmpdir(), "statescript-llvm-cli-"));
  try {
    const llOut = join(dir, "gobreaker.ll");
    const hOut = join(dir, "gobreaker.h");
    const cli = join(process.cwd(), "src/cli.ts");
    const stPath = join(process.cwd(), "ports/gobreaker.verin");

    execFileSync(process.execPath, [
      cli,
      "compile",
      stPath,
      "--target",
      "llvm",
      "--mode",
      "fast",
      "-o",
      llOut,
      "--emit-header",
      hOut,
    ]);

    const ll = readFileSync(llOut, "utf8");
    const h = readFileSync(hOut, "utf8");
    assert.ok(ll.includes("mode=fast, fuel=loops"));
    assert.ok(ll.includes("define i32 @verin_machine_step_fast"));
    assert.ok(h.includes("#define VERIN_EVENT_ALLOW"));
    assert.ok(h.includes("#define VERIN_EVENT_REPORT"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. Native Full-LTO LLVM compilation & live execution (runs automatically once clang is installed)", (t) => {
  const tc = detectLlvmToolchain();
  if (!tc.available) {
    t.skip(`clang not installed yet — install with: ${tc.installHint}`);
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "statescript-native-run-"));
  try {
    // Compile gobreaker.st to a real native executable with Full LTO (-O3 -flto=full) and verify live behavior!
    const src = readFileSync(join(process.cwd(), "ports/gobreaker.verin"), "utf8");
    const { checked } = compile(src, { baseDir: join(process.cwd(), "ports") });
    const exePath = join(dir, "gobreaker_test");
    const driverC = `
#include <assert.h>
#include <stdio.h>
#include "machine.h"

int main(void) {
  VerinMachine* m = verin_machine_new(1000000, 1);
  verin_machine_set_input_max_requests(m, verin_box_f64(2.0));
  verin_machine_set_input_failure_threshold(m, verin_box_f64(3.0));
  verin_machine_start(m);

  VerinVal counts = verin_machine_eval_view(m, VERIN_VIEW_COUNTS, NULL, 0);
  VerinVal gen = verin_get_prop_lit((VerinRtHeader*)m, counts, "generation", 10);
  assert(verin_unbox_i32(gen) == 2);

  /* failure_threshold = 3 -> > 3 (4th consecutive failure) trips closed -> open! */
  for (int i = 0; i < 4; i++) {
    assert(verin_machine_step_fast(m, VERIN_EVENT_ALLOW, NULL, 0) == 1);
    VerinVal rargs[2] = { gen, VERIN_FALSE };
    assert(verin_machine_step_fast(m, VERIN_EVENT_REPORT, rargs, 2) == 1);
  }
  VerinRtHeader* h = (VerinRtHeader*)m;
  assert(h->state_id == VERIN_STATE_OPEN);
  printf("OK_NATIVE_GOBREAKER state=%d\\n", h->state_id);
  verin_machine_free(m);
  return 0;
}
`;
    const gbRes = buildNativeBinary(checked, {
      mode: "fast",
      kind: "exe",
      lto: "full",
      outPath: exePath,
      driverCSource: driverC,
    });
    assert.equal(gbRes.lto, "full");
    const out = execFileSync(exePath, { encoding: "utf8" }).trim();
    assert.ok(out.startsWith("OK_NATIVE_GOBREAKER"), `Unexpected native output: ${out}`);

    // Also verify quick-lru native Full-LTO eviction & deferred-release memory safety across 500 ops!
    const lruSrc = readFileSync(join(process.cwd(), "ports/quick-lru.verin"), "utf8");
    const lruExe = join(dir, "quick_lru_test");
    const lruDriver = `
#include <assert.h>
#include <stdio.h>
#include "machine.h"

int main(void) {
  VerinMachine* m = verin_machine_new(5000000, 1);
  verin_machine_set_input_max_size(m, verin_box_f64(4.0));
  verin_machine_set_input_default_max_age(m, verin_box_f64(0.0));
  verin_machine_start(m);
  VerinVal keys[8];
  for (int k = 0; k < 8; k++) {
    char b[8];
    int n = snprintf(b, sizeof(b), "k%d", k);
    keys[k] = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, b, (uint32_t)n));
  }
  for (int i = 0; i < 500; i++) {
    VerinVal sargs[4] = { keys[i & 7], verin_box_f64((double)i), verin_box_f64(0.0), verin_box_f64(0.0) };
    VerinVal gargs[2] = { keys[i & 7], verin_box_f64(0.0) };
    assert(verin_machine_step_fast(m, VERIN_EVENT_SET, sargs, 4) == 1);
    assert(verin_machine_step_fast(m, VERIN_EVENT_GET, gargs, 2) == 1);
  }
  VerinVal sz = verin_machine_eval_view(m, VERIN_VIEW_SIZE, NULL, 0);
  assert(verin_unbox_i32(sz) == 4);
  printf("OK_NATIVE_LRU size=%d\\n", verin_unbox_i32(sz));
  verin_machine_free(m);
  return 0;
}
`;
    buildNativeBinary(compile(lruSrc, { baseDir: join(process.cwd(), "ports") }).checked, {
      mode: "fast",
      kind: "exe",
      outPath: lruExe,
      driverCSource: lruDriver,
    });
    const lruOut = execFileSync(lruExe, { encoding: "utf8" }).trim();
    assert.equal(lruOut, "OK_NATIVE_LRU size=4");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. Standalone native CLI executable (`compile --target native -o bin`) & live Python ctypes FFI bindgen", (t) => {
  const tc = detectLlvmToolchain();
  if (!tc.available) {
    t.skip(`clang not installed yet — install with: ${tc.installHint}`);
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "statescript-native-cli-ffi-"));
  try {
    const cli = join(process.cwd(), "src/cli.ts");

    // 1. Standalone native CLI executable for `ports/cookie.verin` (zero Node.js at runtime!)
    const cookieBin = join(dir, "cookie_cli");
    execFileSync(process.execPath, [
      cli,
      "compile",
      join(process.cwd(), "ports/cookie.verin"),
      "--target",
      "native",
      "--mode",
      "fast",
      "-o",
      cookieBin,
    ]);
    const parsedOut = execFileSync(cookieBin, ["--view", "parse:session=abc; theme=dark"], { encoding: "utf8" }).trim();
    const parsed = JSON.parse(parsedOut);
    assert.equal(parsed.session, "abc");
    assert.equal(parsed.theme, "dark");

    // 2. Standalone native CLI executable for `ports/gobreaker.verin` with --input & --event!
    const gbBin = join(dir, "gb_cli");
    execFileSync(process.execPath, [
      cli,
      "compile",
      join(process.cwd(), "ports/gobreaker.verin"),
      "--target",
      "native",
      "-o",
      gbBin,
    ]);
    const gbOut = execFileSync(
      gbBin,
      ["--input", "failure_threshold=1", "--event", "allow", "--event", "report:2,false", "--event", "allow", "--event", "report:2,false"],
      { encoding: "utf8" },
    ).trim();
    assert.equal(JSON.parse(gbOut).state, "open");

    // 3. Compile `libcookie.so` + generate Python ctypes bindings + execute live via `python3`!
    const cookieSo = join(dir, "libcookie.so");
    const cookiePy = join(dir, "cookie_bindings.py");
    execFileSync(process.execPath, [
      cli,
      "compile",
      join(process.cwd(), "ports/cookie.verin"),
      "--target",
      "native",
      "--mode",
      "fast",
      "-o",
      cookieSo,
    ]);
    execFileSync(process.execPath, [
      cli,
      "bindgen",
      join(process.cwd(), "ports/cookie.verin"),
      "--target",
      "native",
      "--lang",
      "python",
      "--name",
      "Cookie",
      "--lib",
      cookieSo,
      "-o",
      cookiePy,
    ]);
    const pyOut = execFileSync(
      "python3",
      [
        "-c",
        `import sys; sys.path.insert(0, ${JSON.stringify(dir)}); from cookie_bindings import CookieMachine; m = CookieMachine(); r = m.view(CookieMachine.VIEW_PARSE, "a=1; b=hello%20world"); m.close(); print(r["a"], r["b"])`,
      ],
      { encoding: "utf8" },
    ).trim();
    assert.equal(pyOut, "1 hello world");

    // 4. Verify Go, Rust, and Node N-API native FFI bindings generate cleanly
    const { checked } = compile(readFileSync(join(process.cwd(), "ports/gobreaker.verin"), "utf8"), {
      baseDir: join(process.cwd(), "ports"),
    });
    const goCode = generateNativeBindings(checked, { name: "GoBreaker", lang: "go" });
    const rustCode = generateNativeBindings(checked, { name: "GoBreaker", lang: "rust" });
    const nodeCode = generateNativeBindings(checked, { name: "GoBreaker", lang: "node" });
    assert.ok(goCode.includes('import "C"') && goCode.includes("EventAllow"));
    assert.ok(rustCode.includes('extern "C"') && rustCode.includes("impl Drop for GoBreaker"));
    assert.ok(nodeCode.includes("#include <node_api.h>") && nodeCode.includes("NAPI_MODULE"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6. Content-hashed runtime caching & LTO modes (off | thin | full) + CLI --lto/--opt", (t) => {
  assert.equal(resolveLtoMode(false, "O3"), "off");
  assert.equal(resolveLtoMode("off", "O3"), "off");
  assert.equal(resolveLtoMode(true, "O3"), "full");
  assert.equal(resolveLtoMode("full", "O0"), "full");
  assert.equal(resolveLtoMode("thin", "O3"), "thin");
  assert.equal(resolveLtoMode(undefined, "O3"), "thin");
  assert.equal(resolveLtoMode(undefined, "O2"), "thin");
  assert.equal(resolveLtoMode(undefined, "O1"), "off");
  assert.equal(resolveLtoMode(undefined, "O0"), "off");
  assert.deepEqual(resolveBuildProfile("dev"), { optLevel: "O1", lto: "off", hideRuntimeSymbols: true });
  assert.deepEqual(resolveBuildProfile("fast"), { optLevel: "O3", lto: "thin", hideRuntimeSymbols: true });
  assert.deepEqual(resolveBuildProfile("release"), { optLevel: "O3", lto: "full", hideRuntimeSymbols: true });

  const tc = detectLlvmToolchain();
  if (!tc.available) {
    t.skip(`clang not installed yet — install with: ${tc.installHint}`);
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "statescript-rt-cache-test-"));
  const isolatedCache = join(dir, "cache");
  try {
    const src = `
machine Counter {
  var total: number = 0
  state active {
    on add(n: number) { total = total + n }
  }
  view sum(): number { return total }
}
`;
    const { checked } = compile(src, { mode: "fast" });

    // 1. Cold vs warm cache hit with default ThinLTO (using isolated cache dir)
    const thinExe1 = join(dir, "thin1");
    const thinRes1 = buildNativeBinary(checked, {
      mode: "fast",
      kind: "exe",
      outPath: thinExe1,
      cacheDir: isolatedCache,
    });
    assert.equal(thinRes1.lto, "thin");
    assert.equal(thinRes1.runtimeCacheHit, false);
    assert.ok(thinRes1.runtimeCachePath && existsSync(thinRes1.runtimeCachePath));

    const thinExe2 = join(dir, "thin2");
    const thinRes2 = buildNativeBinary(checked, {
      mode: "fast",
      kind: "exe",
      outPath: thinExe2,
      cacheDir: isolatedCache,
    });
    assert.equal(thinRes2.lto, "thin");
    assert.equal(thinRes2.runtimeCacheHit, true);
    assert.equal(thinRes2.runtimeCachePath, thinRes1.runtimeCachePath);

    // 2. Verify lto: "off" (uses default shared cache cleanly) and kind: "object" (skips runtime compile)
    const offExe = join(dir, "off_exe");
    const offRes = buildNativeBinary(checked, {
      mode: "fast",
      kind: "exe",
      lto: "off",
      optLevel: "O2",
      outPath: offExe,
    });
    assert.equal(offRes.lto, "off");

    const objPath = join(dir, "counter.o");
    const objRes = buildNativeBinary(checked, {
      mode: "fast",
      kind: "object",
      outPath: objPath,
    });
    assert.equal(objRes.runtimeCacheHit, false);
    assert.ok(existsSync(objPath));

    // 3. Verify identical live outputs across ThinLTO and no-LTO + CLI --lto off --opt O1
    const expected = "15";
    for (const exe of [thinExe1, thinExe2, offExe]) {
      const out = execFileSync(exe, ["--event", "add:10", "--event", "add:5", "--view", "sum"], {
        encoding: "utf8",
      }).trim();
      assert.equal(out, expected);
    }

    const cli = join(process.cwd(), "src/cli.ts");
    const cliExe = join(dir, "cookie_fast_dev");
    const cliLog = execFileSync(
      process.execPath,
      [
        cli,
        "compile",
        join(process.cwd(), "ports/cookie.verin"),
        "--target",
        "native",
        "--lto",
        "off",
        "--opt",
        "O1",
        "-o",
        cliExe,
      ],
      { encoding: "utf8" },
    );
    assert.ok(cliLog.includes("LTO=off"), `Expected LTO=off in CLI output: ${cliLog}`);
    const cookieOut = execFileSync(cliExe, ["--view", "parse:k=v"], { encoding: "utf8" }).trim();
    assert.equal(JSON.parse(cookieOut).k, "v");

    // 4. Verify CLI --profile dev and --hide-runtime (default) on .so shared library
    const cliDevExe = join(dir, "cookie_profile_dev");
    const devLog = execFileSync(
      process.execPath,
      [
        cli,
        "compile",
        join(process.cwd(), "ports/cookie.verin"),
        "--target",
        "native",
        "--profile",
        "dev",
        "-o",
        cliDevExe,
      ],
      { encoding: "utf8" },
    );
    assert.ok(devLog.includes("O1, LTO=off"), `Expected O1, LTO=off in CLI output: ${devLog}`);
    assert.equal(
      JSON.parse(execFileSync(cliDevExe, ["--view", "parse:a=42"], { encoding: "utf8" }).trim()).a,
      "42",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("7. Raw mode (`--mode raw`) strips fuel, invariants, and journal on BOTH WASM & LLVM + raw exports", (t) => {
  const src = `
var acc: int = 0
invariant acc < 100

fn tri(n: int): int {
  s = 0
  for i in 0..n {
    s = s + i
  }
  return s
}

state running {
  on add(k: int) {
    acc = acc + tri(k)
  }
}

view total(): int { return acc }
view calc(n: int): int { return tri(n) }
`;
  const { wasm, checked } = compile(src, { mode: "raw" });
  const manifest = readManifest(wasm);
  assert.equal(manifest.mode, "raw");
  assert.equal(manifest.fuelMetering, "off");

  // 1. WASM raw mode: runs with fuelLimit=1 (zero fuel traps), elides invariant (acc > 100 succeeds), zero journal!
  const live = createLiveMachine(wasm, {}, { mode: "raw", fuelLimit: 1 });
  assert.equal(live.snapshot.journal.length, 0);
  const evAdd = live.eventIds.add;
  assert.equal(live.stepRaw(evAdd, 50), true); // tri(50) = 1225 > 100 invariant & >> fuelLimit=1!
  const rawTotal = live.rawView("total");
  assert.equal(rawTotal(), 1225);
  assert.equal(live.snapshot.journal.length, 0);

  // Direct exported raw WASM function `__fn_f_f__tri`
  const rawTri = live.rawExports.__fn_f_f__tri as (n: number) => number;
  assert.equal(typeof rawTri, "function");
  assert.equal(rawTri(100), 4950);

  // 2. LLVM IR raw mode: zero fuel traps, zero journal calls, elided invariant check
  const ll = emitLlvm(checked, { mode: "raw" });
  assert.ok(ll.includes("mode=raw, fuel=off"), "Expected mode=raw, fuel=off header");
  assert.ok(!ll.includes("call void @verin_trap_fuel"), "Raw LLVM IR must emit zero verin_trap_fuel calls");
  assert.ok(!ll.includes("call void @verin_journal_append"), "Raw LLVM IR must emit zero verin_journal_append calls");
  assert.ok(!ll.includes("call void @verin_trap_invariant"), "Raw LLVM IR must emit zero verin_trap_invariant calls");
  assert.ok(ll.includes("define i32 @verin_machine_step_raw("), "Expected verin_machine_step_raw export");

  const tc = detectLlvmToolchain();
  if (!tc.available) {
    t.skip(`clang not installed yet — install with: ${tc.installHint}`);
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "statescript-raw-mode-"));
  try {
    const exe = join(dir, "raw_test");
    const driver = `
#include <assert.h>
#include <stdio.h>
#include "machine.h"

int main(void) {
  VerinMachine* m = verin_machine_new(1, 1); /* fuel_limit=1: would trap if fuel were active */
  verin_machine_start(m);
  VerinVal a[1] = { verin_box_f64(50.0) };
  assert(verin_machine_step_raw(m, VERIN_EVENT_ADD, a, 1) == 1);
  assert(verin_view_total(m) == 1225.0);
  assert(verin_view_calc(m, 100.0) == 4950.0);
  assert(verin_journal_len((VerinRtHeader*)m) == 0);
  printf("OK_RAW %.0f %.0f\\n", verin_view_total(m), verin_view_calc(m, 100.0));
  verin_machine_free(m);
  return 0;
}
`;
    buildNativeBinary(checked, { mode: "raw", kind: "exe", outPath: exe, driverCSource: driver });
    const out = execFileSync(exe, { encoding: "utf8" }).trim();
    assert.equal(out, "OK_RAW 1225 4950");

    // 3. CLI `--mode raw` works end-to-end
    const cli = join(process.cwd(), "src/cli.ts");
    const cliBin = join(dir, "cookie_raw");
    execFileSync(process.execPath, [
      cli,
      "compile",
      join(process.cwd(), "ports/cookie.verin"),
      "--target",
      "native",
      "--mode",
      "raw",
      "-o",
      cliBin,
    ]);
    assert.equal(JSON.parse(execFileSync(cliBin, ["--view", "parse:x=1"], { encoding: "utf8" }).trim()).x, "1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("8. Precompiled runtime/verin_rt.wasm links tiny user .wasm modules with zero inner-loop JS crossings", (t) => {
  const tc = detectLlvmToolchain();
  if (!tc.available) {
    t.skip(`clang/wasm-ld not installed yet — install with: ${tc.installHint}`);
    return;
  }

  // 1. cookie.st view parity
  const cookieSrc = readFileSync(join(process.cwd(), "ports/cookie.verin"), "utf8");
  const cookieBuilt = buildWasmRtModule(compile(cookieSrc, { baseDir: join(process.cwd(), "ports"), mode: "raw" }).checked, {
    mode: "raw",
  });
  assert.ok(cookieBuilt.wasm.byteLength < 20_000, `Expected tiny user .wasm, got ${cookieBuilt.wasm.byteLength}B`);
  const cm = createWasmRtMachine(cookieBuilt);
  const parsed = cm.view("parse", "session=abc; theme=dark") as Record<string, string>;
  assert.equal(parsed.session, "abc");
  assert.equal(parsed.theme, "dark");
  cm.close();

  // 2. gobreaker.st durable state machine transitions
  const gbSrc = readFileSync(join(process.cwd(), "ports/gobreaker.verin"), "utf8");
  const gbBuilt = buildWasmRtModule(compile(gbSrc, { baseDir: join(process.cwd(), "ports"), mode: "raw" }).checked, {
    mode: "raw",
  });
  const gm = createWasmRtMachine(gbBuilt, { max_requests: 2, failure_threshold: 3 });
  const counts = gm.view("counts") as { generation: number };
  assert.equal(counts.generation, 2);
  for (let i = 0; i < 4; i++) {
    assert.equal(gm.stepFast("allow").ok, true);
    assert.equal(gm.stepFast("report", [counts.generation, false]).ok, true);
  }
  assert.equal(gm.stateName(), "open");
  gm.close();

  // 3. levenshtein.st linear-memory DP parity
  const levSrc = readFileSync(join(process.cwd(), "corpus/ports/levenshtein.verin"), "utf8");
  const levBuilt = buildWasmRtModule(
    compile(levSrc, { baseDir: join(process.cwd(), "corpus/ports"), mode: "raw" }).checked,
    { mode: "raw" },
  );
  const lm = createWasmRtMachine(levBuilt);
  assert.equal(lm.view("distance", "kitten", "sitting"), 3);
  lm.close();
});

test("9. Zero-dependency pure-TS i64 NaN-boxed WASM emitter (`emitWasmRt`) links against runtime/verin_rt.wasm", () => {
  // Zero clang / wasm-ld needed — runs everywhere!

  // 1. cookie.st
  const cookieSrc = readFileSync(join(process.cwd(), "ports/cookie.verin"), "utf8");
  const cookieBuilt = emitWasmRt(compile(cookieSrc, { baseDir: join(process.cwd(), "ports"), mode: "raw" }).checked, {
    mode: "raw",
  });
  // cookie.verin embeds tree-shaken pure-Verin SIMD uriEncode/uriDecode/lower/trim (migrated out of verin_rt.wasm)
  assert.ok(cookieBuilt.wasm.byteLength < 20_000, `Expected tiny user .wasm, got ${cookieBuilt.wasm.byteLength}B`);
  const cm = createWasmRtMachine(cookieBuilt);
  const parsed = cm.view("parse", "session=abc; theme=dark") as Record<string, string>;
  assert.equal(parsed.session, "abc");
  assert.equal(parsed.theme, "dark");
  cm.close();

  // 2. gobreaker.st durable state transitions
  const gbSrc = readFileSync(join(process.cwd(), "ports/gobreaker.verin"), "utf8");
  const gbBuilt = emitWasmRt(compile(gbSrc, { baseDir: join(process.cwd(), "ports"), mode: "raw" }).checked, {
    mode: "raw",
  });
  const gm = createWasmRtMachine(gbBuilt, { max_requests: 2, failure_threshold: 3 });
  const counts = gm.view("counts") as { generation: number };
  assert.equal(counts.generation, 2);
  for (let i = 0; i < 4; i++) {
    assert.equal(gm.stepFast("allow").ok, true);
    assert.equal(gm.stepFast("report", [counts.generation, false]).ok, true);
  }
  assert.equal(gm.stateName(), "open");
  gm.close();

  // 3. levenshtein.st + encode-url.st + cron-schedule.st + murmurhash3.st (unsigned 32-bit math + >4-field records + bool views)
  const levBuilt = emitWasmRt(
    compile(readFileSync(join(process.cwd(), "corpus/ports/levenshtein.verin"), "utf8"), {
      baseDir: join(process.cwd(), "corpus/ports"),
      mode: "raw",
    }).checked,
    { mode: "raw" },
  );
  const lm = createWasmRtMachine(levBuilt);
  assert.equal(lm.view("distance", "kitten", "sitting"), 3);
  lm.close();

  const urlBuilt = emitWasmRt(
    compile(readFileSync(join(process.cwd(), "corpus/ports/encode-url.verin"), "utf8"), {
      baseDir: join(process.cwd(), "corpus/ports"),
      mode: "raw",
    }).checked,
    { mode: "raw" },
  );
  const um = createWasmRtMachine(urlBuilt);
  assert.equal(um.view("encode", "café"), "caf%C3%A9");
  um.close();

  const cronBuilt = emitWasmRt(
    compile(readFileSync(join(process.cwd(), "corpus/ports/cron-schedule.verin"), "utf8"), {
      baseDir: join(process.cwd(), "corpus/ports"),
      mode: "raw",
    }).checked,
    { mode: "raw" },
  );
  const crm = createWasmRtMachine(cronBuilt);
  assert.equal(crm.view("match_date", "*/15 9-17 * * mon-fri", 2025, 1, 1, 9, 0, 0), true);
  const nextTick = crm.view("next_utc", "*/15 9-17 * * mon-fri", 2025, 1, 1, 8, 50, 0) as Record<string, any>;
  assert.equal(nextTick.ok, true);
  assert.equal(nextTick.hour, 9);
  assert.equal(nextTick.minute, 0);
  crm.close();

  const mhBuilt = emitWasmRt(
    compile(readFileSync(join(process.cwd(), "corpus/ports/murmurhash3-32.verin"), "utf8"), {
      baseDir: join(process.cwd(), "corpus/ports"),
      mode: "raw",
    }).checked,
    { mode: "raw" },
  );
  const mhm = createWasmRtMachine(mhBuilt);
  const h = mhm.view("hash32", "hello world", 0) as number;
  assert.equal(h, 0x5e928f0f);
  mhm.close();

  // 4. S2 stdlib & full crypto suite directly via precompiled verin_rt.wasm (bit-for-bit vs OpenSSL)
  const s2Src = `
use crypto
var cache = map.lru(cap: 2)
var bits = bitset(128)
state ready {
  on put(k: str, v: i32) { cache.set(k, v) }
  on mark(i: i32) { bits.set(i) }
  on fail_tx() {
    _ = transact {
      cache.set("temp", 999)
      bits.set(100)
      rollback "abort"
    }
  }
}
view test_s2(): record {
  key = crypto.hkdf.sha256(bytes("ikm-material"), bytes("salt-val"), bytes("statescript-aead"), 32)
  nonce = bytes("0123456789ab")
  aad = bytes("header-v1")
  pt = bytes("confidential workflow state!")
  ctAes = crypto.aead.aes256gcm.seal(key, nonce, pt, aad)
  opAes = crypto.aead.aes256gcm.open(key, nonce, ctAes, aad)
  ctCha = crypto.aead.chacha20.seal(key, nonce, pt, aad)
  opCha = crypto.aead.chacha20.open(key, nonce, ctCha, aad)
  kp = crypto.ed25519.keygen()
  sig = crypto.ed25519.sign(kp.secretKey, pt)
  alice = crypto.x25519.keygen()
  bob = crypto.x25519.keygen()
  shA = crypto.x25519.shared(alice.secretKey, bob.publicKey)
  shB = crypto.x25519.shared(bob.secretKey, alice.publicKey)
  return {
    cache_a: cache.peek("a"),
    cache_temp: cache.peek("temp"),
    bit_count: bits.count(),
    bit7: bits.test(7),
    bit100: bits.test(100),
    sha256: crypto.sha256("abc"),
    blake3: crypto.blake3(""),
    hm256: crypto.hmac.sha256("secret-key", "payload"),
    aes_ok: opAes != null && opAes.eq(pt),
    cha_ok: opCha != null && opCha.eq(pt),
    ed_ok: crypto.ed25519.verify(kp.publicKey, pt, sig),
    x25519_ok: crypto.eq(shA, shB) && shA.len == 32,
    scrypt_hex: crypto.scrypt(bytes("password"), bytes("NaCl"), 32, 1024).hex.encode(),
    glob_ok: glob.match("src/**/*.ts", "src/a/main.ts"),
    cidr_ok: ip.cidr.has("10.0.0.0/8", "10.1.2.3")
  }
}
`;
  const s2Built = emitWasmRt(compile(s2Src, { mode: "raw" }).checked, { mode: "raw" });
  const s2m = createWasmRtMachine(s2Built);
  s2m.step({ name: "put", args: ["a", 42] });
  s2m.step({ name: "mark", args: [7] });
  s2m.step({ name: "fail_tx", args: [] });
  const s2 = s2m.view("test_s2") as Record<string, any>;
  assert.equal(s2.cache_a, 42);
  assert.equal(s2.cache_temp, null);
  assert.equal(s2.bit_count, 1);
  assert.equal(s2.bit7, true);
  assert.equal(s2.bit100, false);
  assert.equal(s2.sha256, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(s2.blake3, "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262");
  assert.equal(s2.hm256, "10aa2e1c2538464ff75f0647271e3ba746bca3fcdeaf322c581bf5851e8cddb7");
  assert.equal(s2.aes_ok, true);
  assert.equal(s2.cha_ok, true);
  assert.equal(s2.ed_ok, true);
  assert.equal(s2.x25519_ok, true);
  assert.equal(s2.scrypt_hex, "27b418c674c769d12501fbb1f53bac32df6514c0f28d043872b148b348961a79");
  assert.equal(s2.glob_ok, true);
  assert.equal(s2.cidr_ok, true);
  s2m.close();

  // 5. CLI `--target wasm-rt` works without clang
  const dir = mkdtempSync(join(tmpdir(), "statescript-wasm-rt-cli-"));
  try {
    const outWasm = join(dir, "cookie_rt.wasm");
    const cli = join(process.cwd(), "src/cli.ts");
    const log = execFileSync(
      process.execPath,
      [cli, "compile", join(process.cwd(), "ports/cookie.verin"), "--target", "wasm-rt", "--mode", "raw", "-o", outWasm],
      { encoding: "utf8" },
    );
    assert.ok(log.includes("i64 wasm-rt, zero clang"), `Unexpected CLI log: ${log}`);
    assert.ok(existsSync(outWasm));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
