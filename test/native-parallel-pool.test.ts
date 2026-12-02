import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNativeBinary, compile, detectLlvmToolchain } from "../src/index.ts";

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

describe("Phase 4: VERIN_FLAG_SHARED Freeze-on-Share & Bounded Persistent Worker Pool", () => {
  it("1. Native parallel { ... }, race { ... }, & | par(...) match WASM semantics with local & durable captures", () => {
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-p4-par-"));
    try {
      const src = `
        var scale: int = 10
        var prefix: str = "item-"
        var last: any = null
        view result(): any = last

        fn computeA(x: int): int {
          return x * 2 + scale
        }
        fn computeB(x: int): int {
          return x * 3 + scale
        }
        fn alwaysFail(): any {
          return fail("boom")
        }

        state idle {
          on run(base: int) {
            parRes = parallel {
              a = computeA(base)
              b = computeB(base)
            }
            raceRes = race {
              broken = alwaysFail()
              steady = computeB(base)
            }
            mapped = [1, 2, 3, 4, 5, 6] | par(x => prefix + str(x * base + scale))
            last = { par: parRes, race: raceRes, mapped: mapped }
            -> done
          }
        }
        final state done
      `;
      const compiled = compile(src);
      const binPath = join(dir, "par-test");
      buildNativeBinary(compiled.checked, {
        kind: "exe",
        outPath: binPath,
        profile: "dev",
        lto: "off",
      });

      const out = JSON.parse(execFileSync(binPath, ["--event", "run:5", "--view", "result"], { encoding: "utf8" }));
      assert.deepEqual(out.par, { a: 20, b: 25 });
      assert.deepEqual(out.race, { winner: "steady", value: 25 });
      assert.deepEqual(out.mapped, ["item-15", "item-20", "item-25", "item-30", "item-35", "item-40"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("2. Native race { ... } cancels and reaps losing subprocess + background grandchild via VerinCancelToken", () => {
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-p4-race-"));
    try {
      const pidFile = join(dir, "loser.pid");
      const src = `
        use proc
        var last: any = null
        view result(): any = last
        state idle {
          on go() {
            last = race {
              slow = proc.exec("sh", ["-c", "sleep 30 & echo $! > ${pidFile}; wait"], null, { graceMs: 150 })
              fast = proc.exec("sh", ["-c", "sleep 0.2; printf fast-won"])
            }
            -> done
          }
        }
        final state done
      `;
      const compiled = compile(src);
      const binPath = join(dir, "race-proc");
      buildNativeBinary(compiled.checked, {
        kind: "exe",
        outPath: binPath,
        allowCapabilities: ["proc"],
        profile: "dev",
        lto: "off",
      });

      const t0 = Date.now();
      const out = JSON.parse(execFileSync(binPath, ["--event", "go", "--view", "result"], { encoding: "utf8" }));
      const elapsed = Date.now() - t0;

      assert.equal(out.winner, "fast");
      assert.equal(out.value.ok, true);
      assert.equal(out.value.stdout, "fast-won");
      assert.ok(elapsed < 4000, `expected race to cancel loser promptly, took ${elapsed}ms`);

      const gcPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      assert.ok(gcPid > 1);
      assert.equal(isPidAlive(gcPid), false, `losing race grandchild PID ${gcPid} must be reaped!`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("3. ThreadSanitizer (-fsanitize=thread) & AddressSanitizer (-fsanitize=address) clean on shared frozen values & COW", () => {
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-p4-san-"));
    try {
      const src = `
        var sharedList: any = ["alpha", "beta", "gamma", "delta"]
        var sharedRec: any = { tag: "v1", count: 42 }
        var last: any = null
        view result(): any = last

        fn work(idx: int): any {
          s = sharedList[idx % 4] + ":" + sharedRec.tag
          return { key: s, val: idx * sharedRec.count }
        }

        state idle {
          on run() {
            xs = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] | par(i => work(i))
            p = parallel {
              first = xs[0].key
              lastItem = xs[11].val
            }
            // Also verify COW mutation on durable vars after sharing does not race or corrupt!
            sharedList = [...sharedList, "epsilon"]
            sharedRec = sharedRec.set("count", 100)
            last = { p: p, listLen: sharedList.len, recCount: sharedRec.count }
            -> done
          }
        }
        final state done
      `;
      const compiled = compile(src);

      // ASAN + LSan
      const asanBin = join(dir, "p4-asan");
      buildNativeBinary(compiled.checked, {
        kind: "exe",
        outPath: asanBin,
        profile: "dev",
        lto: "off",
        noCache: true,
        extraCFlags: ["-fsanitize=address", "-g"],
        extraLinkerFlags: ["-fsanitize=address"],
      });
      const asanOut = JSON.parse(execFileSync(asanBin, ["--event", "run", "--view", "result"], { encoding: "utf8" }));
      assert.equal(asanOut.p.first, "alpha:v1");
      assert.equal(asanOut.p.lastItem, 11 * 42);
      assert.equal(asanOut.listLen, 5);
      assert.equal(asanOut.recCount, 100);

      // TSan
      const tsanBin = join(dir, "p4-tsan");
      buildNativeBinary(compiled.checked, {
        kind: "exe",
        outPath: tsanBin,
        profile: "dev",
        lto: "off",
        noCache: true,
        extraCFlags: ["-fsanitize=thread", "-g"],
        extraLinkerFlags: ["-fsanitize=thread"],
      });
      const tsanOut = JSON.parse(execFileSync(tsanBin, ["--event", "run", "--view", "result"], { encoding: "utf8" }));
      assert.equal(tsanOut.p.first, "alpha:v1");
      assert.equal(tsanOut.p.lastItem, 11 * 42);
      assert.equal(tsanOut.listLen, 5);
      assert.equal(tsanOut.recCount, 100);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
