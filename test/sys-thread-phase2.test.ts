import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { buildNativeBinary, check, detectLlvmToolchain, parse } from "../src/index.ts";

const tc = detectLlvmToolchain();
const hostArch = process.arch === "arm64" ? "arm64" : "x86_64";
const hostOs = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";

function runNativeSys(
  src: string,
  allowCaps: string[],
  extraLinkerFlags: string[] = [],
  extraCFlags: string[] = [],
): { emits: Array<{ event: string; args: any[] }>; rawOut: string; binPath?: string } {
  const dir = mkdtempSync(join(tmpdir(), "verin-sys-thread-"));
  try {
    const ast = parse(src);
    const checked = check(ast, { target: { os: hostOs, arch: hostArch, kind: "native", backend: "llvm" } });
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    assert.equal(errs.length, 0, `Unexpected check errors:\n${errs.map((e) => e.message).join("\n")}`);
    const binPath = join(dir, "app");
    buildNativeBinary(checked, {
      outPath: binPath,
      kind: "executable",
      mode: "fast",
      optLevel: "O2",
      lto: "off",
      allowCapabilities: allowCaps,
      extraCFlags,
      extraLinkerFlags,
    });
    const rawOut = execFileSync(binPath, [], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const parsed = JSON.parse(rawOut.trim());
    return { emits: parsed.emits ?? [], rawOut };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("#49.6: sys.thread quarantine gates (WASM rejection, missing use sys.thread, missing --allow-cap, symbol isolation)", () => {
  // 1. WASM rejects `use sys.thread`
  const wasmRes = check(parse(`use sys.thread\nemit ok(1)\n`), {
    target: { os: "linux", arch: "x86_64", kind: "wasm", backend: "wasm" },
  });
  assert.ok(
    wasmRes.diagnostics.some((d) => d.severity === "error" && d.message.includes("sys.thread") && d.message.includes("WASM")),
  );

  // 2. `sys.thread.id()` without `use sys.thread` fails
  const missingCall = check(parse(`emit ok(sys.thread.id())\n`), {
    target: { os: hostOs, arch: hostArch, kind: "native", backend: "llvm" },
  });
  assert.ok(missingCall.diagnostics.some((d) => d.severity === "error" && d.message.includes("sys.thread")));

  // 3. `struct(c)` with `Atomic[u64]` or `Mutex` without `use sys.thread` fails
  const missingField = check(
    parse(`use sys.mem\nstruct(c) Bad { lock: Mutex; c: Atomic[u64] }\nemit ok(1)\n`),
    { target: { os: hostOs, arch: hostArch, kind: "native", backend: "llvm" } },
  );
  assert.ok(missingField.diagnostics.some((d) => d.severity === "error" && d.message.includes("use sys.thread")));

  // 4. Native build rejects `sys.thread` without `--allow-cap sys.thread` (even when `sys.ffi` is granted)
  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-sys-th-gate-"));
    try {
      const checked = check(parse(`use sys.thread\nemit ok(sys.thread.id())\n`), {
        target: { os: hostOs, arch: hostArch, kind: "native", backend: "llvm" },
      });
      assert.throws(
        () =>
          buildNativeBinary(checked, {
            outPath: join(dir, "denied"),
            kind: "executable",
            allowCapabilities: ["sys.ffi"],
          }),
        /denied by default.*sys\.thread/,
      );

      // 5. `sys.ffi`-only native binary compiles with VERIN_SYS_THREAD=0 and links zero `verin_sys_thread_*` symbols
      const ffiChecked = check(parse(`use sys.ffi\nemit ok(sys.ffi.errno())\n`), {
        target: { os: hostOs, arch: hostArch, kind: "native", backend: "llvm" },
      });
      const ffiBin = join(dir, "ffi_only");
      buildNativeBinary(ffiChecked, {
        outPath: ffiBin,
        kind: "executable",
        optLevel: "O2",
        lto: "off",
        allowCapabilities: ["sys.ffi"],
      });
      const syms = execFileSync("nm", [ffiBin], { encoding: "utf8" });
      const threadSyms = syms.split("\n").filter((l) => l.includes("verin_sys_thread_"));
      assert.equal(threadSyms.length, 0, `Unexpected verin_sys_thread_* symbols in sys.ffi-only binary`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("#49.7: 4-thread SMP contention with Mutex, Cond (wait/timeout/notify.all), Atomic[T], PtrMut[struct(c)], and join under ASAN+UBSAN", (t) => {
  if (!tc.available) {
    t.skip("clang not available");
    return;
  }
  const src = `
use sys.thread
use sys.mem

struct(c) Shared {
  lock: Mutex
  cv: Cond
  count: Atomic[u64]
  bits: Atomic[u32]
  done: Atomic[u32]
  sum: i64
  ready: i32
}

export "C" fn worker(arg: PtrMut[Shared]): i64 {
  sys.thread.name("verin-wrk")
  tid: u64 = sys.thread.id()
  if tid == 0 {
    return -1
  }

  // Wait on CondVar until main sets ready == 1 and broadcasts notify.all()
  arg.lock.lock()
  while arg.ready == 0 {
    arg.cv.wait(arg.lock, timeout: 2000ms)
  }
  arg.lock.unlock()

  // 2,000 lock-free atomic increments per worker (4 * 2,000 = 8,000 exact)
  i: i64 = 0
  while i < 2000 {
    arg.count.fetch.add(1, order: .acq_rel)
    i = i + 1
  }

  // 500 mutex-protected increments per worker (4 * 500 = 2,000 exact)
  j: i64 = 0
  while j < 500 {
    arg.lock.lock()
    arg.sum = arg.sum + 1
    arg.lock.unlock()
    j = j + 1
  }

  // Record worker bit via atomic fetch.or
  idx: u64 = arg.done.fetch.add(1, order: .seq)
  arg.bits.fetch.or(1 << idx, order: .release)
  sys.thread.fence(order: .seq)
  sys.thread.yield()
  return idx + 10
}

fn runThreads(): str {
  shared = Shared {
    lock: sys.thread.mutex(),
    cv: sys.thread.cond(),
    count: 0,
    bits: 0,
    done: 0,
    sum: 0,
    ready: 0,
  }
  defer shared.lock.free()
  defer shared.cv.free()

  // Verify timed condvar wait times out cleanly when unsignaled
  shared.lock.lock()
  timedOutOk = !shared.cv.wait(shared.lock, timeout: 10ms)
  shared.lock.unlock()

  // Verify try.lock and m.with(() => ...)
  tryOk = shared.lock.try.lock()
  if tryOk {
    shared.lock.unlock()
  }
  withVal = shared.lock.with(() => 77)

  // Spawn 4 worker OS threads
  t0 = sys.thread.spawn(worker, shared)
  t1 = sys.thread.spawn(worker, shared)
  t2 = sys.thread.spawn(worker, shared)
  t3 = sys.thread.spawn(worker, shared)
  t0.pin(core: 0)
  sys.thread.sleep(5ms)

  // Wake all 4 workers simultaneously
  shared.lock.lock()
  shared.ready = 1
  shared.cv.notify.all()
  shared.lock.unlock()

  // Join all 4 workers and sum their return values: (10+11+12+13 = 46)
  rSum = t0.join() + t1.join() + t2.join() + t3.join()
  totalCount = shared.count.load(order: .acquire)
  totalBits = shared.bits.load(order: .acquire)
  totalSum = shared.sum
  sz = sys.mem.sizeof(Shared)

  return (timedOutOk ? "1" : "0") + "|" + (tryOk ? "1" : "0") + "|" + str(withVal) + "|" + str(rSum) + "|" + str(totalCount) + "|" + str(totalBits) + "|" + str(totalSum) + "|" + (sz >= 40 ? "1" : "0")
}

emit out(runThreads())
`;
  const sanFlags = process.platform === "darwin" ? [] : ["-fsanitize=address,undefined"];
  const { emits } = runNativeSys(src, ["sys.thread", "sys.mem"], sanFlags, sanFlags);
  assert.equal(emits.length, 1);
  assert.equal(emits[0]!.args[0], "1|1|77|46|8000|15|2000|1");
});

test("#49.8: Standalone Atomic[u64] (exact >2^53) and Atomic[bool] operations (load/store/swap/cas/cas.weak/fetch.*)", (t) => {
  if (!tc.available) {
    t.skip("clang not available");
    return;
  }
  const src = `
use sys.thread

fn testAtomics(): str {
  a: Atomic[u64] = 0x1000000000000000
  a.fetch.add(0x0102030405060708, order: .acq_rel)
  exactAdd = a.load(order: .acquire) == 0x1102030405060708

  oldSub = a.fetch.sub(8, order: .seq)
  exactSub = (oldSub == 0x1102030405060708) && (a.load() == 0x1102030405060700)

  a.fetch.or(0x00ff, order: .relaxed)
  a.fetch.and(0xffffffffffffff0f, order: .relaxed)
  a.fetch.xor(0x000a, order: .relaxed)
  exactBits = a.load() == 0x1102030405060705

  casFail = a.cas(0x999, 0x123, order: .seq)
  casOk = a.cas(0x1102030405060705, 0xdeadbeefcafebabe, order: .acq_rel)
  swapped = a.swap(42, order: .seq)
  exactSwap = (swapped == 0xdeadbeefcafebabe) && (a.load() == 42)

  b = sys.thread.atomic.bool(false)
  b0 = b.load(order: .acquire)
  b.store(true, order: .release)
  b1 = b.load(order: .acquire)
  bOld = b.swap(false)
  bCas = b.cas(false, true)
  bFinal = b.load()

  return (exactAdd ? "1" : "0") + "|" + (exactSub ? "1" : "0") + "|" + (exactBits ? "1" : "0") + "|" + (!casFail && casOk ? "1" : "0") + "|" + (exactSwap ? "1" : "0") + "|" + (!b0 && b1 && bOld && bCas && bFinal ? "1" : "0")
}

emit out(testAtomics())
`;
  const sanFlags = process.platform === "darwin" ? [] : ["-fsanitize=address,undefined"];
  const { emits } = runNativeSys(src, ["sys.thread"], sanFlags, sanFlags);
  assert.equal(emits.length, 1);
  assert.equal(emits[0]!.args[0], "1|1|1|1|1|1");
});
