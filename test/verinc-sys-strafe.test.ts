import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, arch, platform } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const CLI = join(ROOT, "src", "cli.ts");
const VERINC_SRC = join(ROOT, "compiler", "verinc.verin");
const RUNTIME_DIR = join(ROOT, "runtime");
const STRAFE_SRC_DIR = resolve(ROOT, "..", "strafe", "src");

function runCmd(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): string {
  return execFileSync(cmd, args, {
    cwd: opts.cwd ?? ROOT,
    env: opts.env ?? process.env,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function makeNoNodeEnv(tmpDir: string): NodeJS.ProcessEnv {
  const shimDir = join(tmpDir, "no-node-bin");
  execFileSync("mkdir", ["-p", shimDir]);
  const fakeNode = join(shimDir, "node");
  writeFileSync(fakeNode, "#!/bin/sh\necho 'ERROR: node must not be invoked' >&2\nexit 99\n", { mode: 0o755 });
  return { ...process.env, PATH: `${shimDir}:${process.env.PATH ?? "/usr/bin:/bin"}` };
}

describe("Self-hosted verinc: #49 sys.* parity & Strafe single-pass native backend", () => {
  it("enforces default-deny sys.* quarantine, compiles & runs live sys.ffi/mem/thread + extern C + defer, and links zero verin_sys_* into pure binaries", () => {
    const tmp = mkdtempSync(join(tmpdir(), "verinc-sys-"));
    try {
      const verinc0 = join(tmp, "verinc0");
      const verinc1 = join(tmp, "verinc1");
      const noNodeEnv = makeNoNodeEnv(tmp);

      // Build verinc0 (via TS compiler) -> verinc1 (self-hosted native compiler, zero Node.js)
      runCmd(process.execPath, [
        CLI, "compile", VERINC_SRC,
        "--target", "native", "--app", "--mode", "fast", "--fuel", "off",
        "--allow-cap", "fs,os,pty,proc",
        "-o", verinc0,
      ]);
      runCmd(verinc0, [
        "build", VERINC_SRC,
        `--runtime-dir=${RUNTIME_DIR}`,
        `-o=${verinc1}`,
      ], { env: noNodeEnv });

      // 1. Default-deny quarantine check: `use sys.ffi` MUST fail without `--allow-cap=sys.ffi`
      const sysProgPath = join(tmp, "sys_demo.verin");
      writeFileSync(sysProgPath, `
use pty, sys.ffi, sys.mem, sys.thread

extern "C" {
  fn c_strlen(s: Ptr[u8]): usize as "strlen"
  fn c_abs(x: i32): i32 as "abs"
}

export "C" fn thread_worker(arg: PtrMut[u8]): i64 {
  cur = arg.as.i64le()
  next = cur + 17
  arg.write.i64le(next)
  return next * 2
}

fn checkDeferAndFfi(): int {
  cs = sys.ffi.cstr.alloc("hello-verinc")
  defer { sys.ffi.cstr.free(cs) }
  sLen = c_strlen(cs)
  rt = sys.ffi.cstr.read(cs)
  litLen = c_strlen(c"abcde")
  absVal = c_abs(-42)
  if rt != "hello-verinc" { return -1 }
  return sLen + litLen + absVal
}

buf = sys.mem.alloc(64, 16)
defer { sys.mem.free(buf) }
buf.write.i64le(25)
buf.offset(8).write.u32le(123456)

mtx = Mutex.new()
defer { mtx.free() }
mtx.lock()
t = sys.thread.spawn(thread_worker, buf)
jret = t.join()
mtx.unlock()

ffiSum = checkDeferAndFfi()
afterVal = buf.as.i64le()
u32Val = buf.offset(8).as.u32le()
pty.writeln("SYS_OK:" + str(ffiSum) + ":" + str(afterVal) + ":" + str(jret) + ":" + str(u32Val))
return 0
`, "utf8");

      const blockedOut = join(tmp, "sys_blocked");
      let blockedErr = "";
      try {
        runCmd(verinc1, ["build", sysProgPath, `--runtime-dir=${RUNTIME_DIR}`, `-o=${blockedOut}`], { env: noNodeEnv });
      } catch (e: any) {
        blockedErr = String(e.stdout ?? "") + String(e.stderr ?? "");
      }
      assert.match(blockedErr, /Quarantine error.*sys\.ffi/, `Expected quarantine rejection, got: ${blockedErr}`);
      assert.ok(!existsSync(blockedOut), "Blocked binary must not be created");

      // 2. Grant `--allow-cap=pty,sys.ffi,sys.mem,sys.thread` and run live native binary
      const sysBin = join(tmp, "sys_demo");
      const buildOut = runCmd(verinc1, [
        "build", sysProgPath,
        "--allow-cap=pty,sys.ffi,sys.mem,sys.thread",
        `--runtime-dir=${RUNTIME_DIR}`,
        `-o=${sysBin}`,
      ], { env: noNodeEnv });
      assert.match(buildOut, /^BUILT /);

      const runOut = runCmd(sysBin, [], { env: noNodeEnv }).trim();
      // ffiSum = strlen("hello-verinc")(12) + strlen("abcde")(5) + abs(-42)(42) = 59
      // afterVal = 25 + 17 = 42; jret = 42 * 2 = 84; u32Val = 123456
      assert.equal(runOut, "SYS_OK:59:42:84:123456");

      // 3. Pure Verin binary built by verinc1 MUST contain ZERO `verin_sys_` symbols
      const pureProgPath = join(tmp, "pure_demo.verin");
      writeFileSync(pureProgPath, `
use pty
pure fn fib(n: int): int {
  if n <= 1 { return n }
  return fib(n - 1) + fib(n - 2)
}
pty.writeln("PURE_OK:" + str(fib(10)))
return 0
`, "utf8");
      const pureBin = join(tmp, "pure_demo");
      runCmd(verinc1, [
        "build", pureProgPath,
        `--runtime-dir=${RUNTIME_DIR}`,
        `-o=${pureBin}`,
      ], { env: noNodeEnv });
      assert.equal(runCmd(pureBin, [], { env: noNodeEnv }).trim(), "PURE_OK:55");
      const nmOut = runCmd("nm", [pureBin]);
      assert.ok(!nmOut.includes("verin_sys_"), "Pure Verin binary must not link any verin_sys_* symbols");

      // 4. Optional Strafe single-pass native object backend test (runs when sibling `../strafe/src` exists; read-only)
      if (existsSync(join(STRAFE_SRC_DIR, "ll_parse.verin")) && (platform() === "linux" || platform() === "darwin")) {
        const isArm = arch() === "arm64";
        const isDarwin = platform() === "darwin";
        const relStrafe = relative(tmp, STRAFE_SRC_DIR).replace(/\\/g, "/");
        const impBase = relStrafe.startsWith(".") ? relStrafe : `./${relStrafe}`;
        const strafeCcSrc = join(tmp, "strafe_cc.verin");
        const strafeCcBin = join(tmp, "strafe-cc");
        writeFileSync(strafeCcSrc, `
use os, fs, pty
use ${impBase}/abi as abi
use ${impBase}/ll_parse as ll_parse
use ${impBase}/ir_emit_x64 as ir_emit_x64
use ${impBase}/ir_emit_a64 as ir_emit_a64
use ${impBase}/obj_elf as obj_elf
use ${impBase}/obj_macho as obj_macho

args = os.args()
if args.len < 3 {
  pty.writeln("Usage: strafe-cc <in.ll> -o <out.o>")
  return 2
}
llPath = args[0]
outObj = args[2]
llText = fs.read(llPath).text
m = ll_parse.parseLl(llText, 8)
if !m.ok {
  pty.writeln("strafe parse error (" + str(m.errLine) + ":" + str(m.errCol) + "): " + m.err)
  return 1
}
o = ${isArm
  ? `ir_emit_a64.emitIrA64(m, abi.ARCH_ARM64, ${isDarwin ? "abi.ABI_AAPCS64_DARWIN" : "abi.ABI_AAPCS64_LINUX"})`
  : `ir_emit_x64.emitIrX64(m, abi.ARCH_X64_AVX2, abi.ABI_SYSV_X64)`}
if !o.ok {
  pty.writeln("strafe emit error: " + o.err)
  return 1
}
res = ${isDarwin ? "obj_macho.emitMachO64(o)" : "obj_elf.emitElf64(o)"}
if !res.ok {
  pty.writeln("strafe obj error: " + res.err)
  return 1
}
fs.write(outObj, res.bytes)
return 0
`, "utf8");

        runCmd(process.execPath, [
          CLI, "compile", strafeCcSrc,
          "--target", "native", "--app", "--mode", "fast", "--fuel", "off",
          "--allow-cap", "fs,os,pty",
          "-o", strafeCcBin,
        ]);

        const strafeBin = join(tmp, "pure_demo_strafe");
        const strafeBuildOut = runCmd(verinc1, [
          "build", pureProgPath,
          "--backend=strafe",
          `--strafe-bin=${strafeCcBin}`,
          `--runtime-dir=${RUNTIME_DIR}`,
          `-o=${strafeBin}`,
        ], { env: noNodeEnv });
        assert.match(strafeBuildOut, /^BUILT \[strafe\] /);
        assert.ok(existsSync(`${strafeBin}.strafe.o`), "Strafe must emit native .o object file");
        const strafeRunOut = runCmd(strafeBin, [], { env: noNodeEnv }).trim();
        assert.equal(strafeRunOut, "PURE_OK:55", "Strafe-compiled native binary must match clang output bit-for-bit");

        // 5. Full self-hosting on Strafe: verinc1 -> verinc2_strafe -> verinc3_strafe (bit-exact .ll AND .o fixed point)
        const sha256 = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
        const v2s = join(tmp, "verinc2_strafe");
        const v2sLl = join(tmp, "verinc2_strafe.ll");
        const v3s = join(tmp, "verinc3_strafe");
        const v3sLl = join(tmp, "verinc3_strafe.ll");
        runCmd(verinc1, [
          "build", VERINC_SRC,
          "--backend=strafe",
          `--strafe-bin=${strafeCcBin}`,
          `--runtime-dir=${RUNTIME_DIR}`,
          `--emit-ll=${v2sLl}`,
          `-o=${v2s}`,
        ], { env: noNodeEnv });
        assert.match(runCmd(v2s, ["self-test"], { env: noNodeEnv }), /ok=true fns=3 wasmBytes=211 tokens=115/);
        runCmd(v2s, [
          "build", VERINC_SRC,
          "--backend=strafe",
          `--strafe-bin=${strafeCcBin}`,
          `--runtime-dir=${RUNTIME_DIR}`,
          `--emit-ll=${v3sLl}`,
          `-o=${v3s}`,
        ], { env: noNodeEnv });
        assert.equal(sha256(v2sLl), sha256(v3sLl), "Strafe self-hosted Stage 2 and Stage 3 .ll must be byte-identical");
        assert.equal(sha256(`${v2s}.strafe.o`), sha256(`${v3s}.strafe.o`), "Strafe self-hosted Stage 2 and Stage 3 .o must be byte-identical");
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
