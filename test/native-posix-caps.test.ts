import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildNativeBinary, check, parse } from "../src/index.ts";

test("native POSIX capabilities are default-deny and link-time stripped from ELF symbols", () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-posix-"));
  try {
    // 1. Pure Verin binary -> zero network/process/open symbols in ELF (`nm -u`)
    const pureSrc = `
      state main {
        entry { return 0 }
      }
    `;
    const pureExe = join(dir, "pure");
    buildNativeBinary(check(parse(pureSrc)), {
      outPath: pureExe,
      kind: "app",
      mode: "fast",
      lto: "thin",
    });
    const pureSyms = execFileSync("nm", ["-u", pureExe], { encoding: "utf8" });
    for (const forbidden of ["socket", "connect", "fork", "execvp", "mkdir", "chmod"]) {
      assert.equal(new RegExp(`\\b${forbidden}(@|$)`, "m").test(pureSyms), false, `pure ELF unexpectedly links ${forbidden}`);
    }

    // 2. Default-deny: using `use os` or `use net` without `allowCapabilities` throws
    const osFsSrc = `
      use os
      use fs
      state main {
        entry {
          args = os.args()
          outPath = args[0]
          fs.write(outPath, "hello:" + os.env("VERIN_TEST_ENV"), 384)
          fs.append(outPath, "\\nsecond\\n", 384)
          rd = fs.read(outPath)
          os.stdout(rd.text)
          return 7
        }
      }
    `;
    const checkedOsFs = check(parse(osFsSrc));
    assert.equal(checkedOsFs.diagnostics.filter((d) => d.severity === "error").length, 0);

    assert.throws(
      () => buildNativeBinary(checkedOsFs, { outPath: join(dir, "denied"), kind: "app" }),
      /Capability policy denied/,
    );
    assert.throws(
      () => buildNativeBinary(checkedOsFs, { outPath: join(dir, "denied2"), kind: "app", allowCapabilities: ["os"] }),
      /Capability policy denied.*fs/,
    );

    // 3. Granting ONLY ["os", "fs"] compiles cleanly, runs `--app` with exit code 7, and has ZERO net/proc symbols!
    const appExe = join(dir, "osfs-app");
    buildNativeBinary(checkedOsFs, {
      outPath: appExe,
      kind: "app",
      mode: "fast",
      lto: "thin",
      allowCapabilities: ["os", "fs"],
    });
    const appSyms = execFileSync("nm", ["-u", appExe], { encoding: "utf8" });
    for (const forbidden of ["socket", "connect", "fork", "execvp"]) {
      assert.equal(new RegExp(`\\b${forbidden}(@|$)`, "m").test(appSyms), false, `os+fs ELF unexpectedly links ${forbidden}`);
    }

    const outFile = join(dir, "sub/out.txt");
    let exitCode = 0;
    let stdout = "";
    try {
      stdout = execFileSync(appExe, [outFile], {
        encoding: "utf8",
        env: { ...process.env, VERIN_TEST_ENV: "verin-ok" },
      });
    } catch (e: any) {
      exitCode = e.status;
      stdout = String(e.stdout ?? "");
    }
    assert.equal(exitCode, 7);
    assert.equal(stdout, "hello:verin-ok\nsecond\n");
    assert.equal(readFileSync(outFile, "utf8"), "hello:verin-ok\nsecond\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
