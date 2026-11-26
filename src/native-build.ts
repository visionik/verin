import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CheckedProgram } from "./checker.ts";
import { emitCHeader, emitLlvm, type EmitLlvmOptions } from "./llvm-emit.ts";

export interface LlvmToolchainInfo {
  available: boolean;
  clangPath?: string;
  clangVersion?: string;
  hasLld: boolean;
  installHint: string;
}

export interface NativeBuildOptions extends EmitLlvmOptions {
  /** Output kind: `"shared"` (.so/.dylib), `"object"` (.o), or `"exe"` (requires `driverC` source). */
  kind?: "shared" | "object" | "exe";
  /** Output file path. */
  outPath: string;
  /** Optional `.h` header output path. */
  headerOutPath?: string;
  /** Optional C driver source file (containing `main()`) when `kind === "exe"`. */
  driverCSource?: string;
  /** Optimization level (`"O3"` default). */
  optLevel?: "O0" | "O2" | "O3";
  /** Enable Full LTO cross-boundary bitcode inlining (`true` default). */
  lto?: boolean;
  /** Tune for current CPU (`-march=native`, `true` default). */
  marchNative?: boolean;
}

export interface NativeBuildResult {
  outPath: string;
  headerPath?: string;
  llBytes: number;
  clangVersion: string;
}

const RUNTIME_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "runtime");

export function detectLlvmToolchain(): LlvmToolchainInfo {
  const installHint = "sudo apt update && sudo apt install -y clang lld llvm";
  try {
    const clangPath = execFileSync("which", ["clang"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (!clangPath) return { available: false, hasLld: false, installHint };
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
    return { available: true, clangPath, clangVersion, hasLld, installHint };
  } catch {
    return { available: false, hasLld: false, installHint };
  }
}

/**
 * Compiles a checked StateScript program to a native binary / shared library / object
 * via LLVM IR (`.ll`) + C11 runtime bitcode (`.bc`) + Full LTO (`clang -O3 -flto=full`).
 */
export function buildNativeBinary(checked: CheckedProgram, options: NativeBuildOptions): NativeBuildResult {
  const tc = detectLlvmToolchain();
  if (!tc.available || !tc.clangPath) {
    throw new Error(
      `LLVM/clang toolchain not found on PATH.\nInstall it with:\n  ${tc.installHint}\n(Or use \`--target llvm\` to emit textual .ll IR without clang installed.)`,
    );
  }

  const rtC = join(RUNTIME_DIR, "statescript_rt.c");
  if (!existsSync(rtC)) {
    throw new Error(`Native runtime not found at ${rtC}`);
  }

  const ll = emitLlvm(checked, options);
  const hdr = emitCHeader(checked, options);
  if (options.headerOutPath) {
    writeFileSync(options.headerOutPath, hdr, "utf8");
  }

  const workDir = mkdtempSync(join(tmpdir(), "statescript-llvm-"));
  try {
    const llPath = join(workDir, "module.ll");
    const hdrPath = join(workDir, "machine.h");
    const rtBcPath = join(workDir, "statescript_rt.bc");
    writeFileSync(llPath, ll, "utf8");
    writeFileSync(hdrPath, hdr, "utf8");

    const opt = `-${options.optLevel ?? "O3"}`;
    const march = options.marchNative !== false ? ["-march=native"] : [];
    const useLto = options.lto !== false;
    const kind = options.kind ?? "shared";

    // Step 1: Compile C11 runtime to LLVM bitcode (.bc) so Full LTO inlines runtime ops into .ll loops!
    const rtArgs = [
      "-std=c11",
      opt,
      ...march,
      ...(kind === "shared" ? ["-fPIC"] : []),
      ...(useLto ? ["-emit-llvm", "-c"] : ["-c"]),
      `-I${RUNTIME_DIR}`,
      rtC,
      "-o",
      rtBcPath,
    ];
    execFileSync(tc.clangPath, rtArgs, { stdio: "pipe" });

    // Step 2: Compile & link `.ll` + runtime `.bc` (+ optional driver C) with Full LTO!
    const linkArgs: string[] = [
      opt,
      ...march,
      ...(useLto ? ["-flto=full"] : []),
      ...(tc.hasLld && kind !== "object" ? ["-fuse-ld=lld"] : []),
      "-Wno-override-module",
    ];

    if (kind === "object") {
      linkArgs.push("-c", llPath, "-o", options.outPath);
    } else if (kind === "shared") {
      linkArgs.push("-shared", "-fPIC", llPath, rtBcPath, "-lm", "-o", options.outPath);
    } else {
      const driverPath = join(workDir, "driver.c");
      writeFileSync(driverPath, options.driverCSource ?? "int main(void) { return 0; }\n", "utf8");
      linkArgs.push(
        `-I${RUNTIME_DIR}`,
        `-I${workDir}`,
        llPath,
        rtBcPath,
        driverPath,
        "-lm",
        "-o",
        options.outPath,
      );
    }

    execFileSync(tc.clangPath, linkArgs, { stdio: "pipe" });

    return {
      outPath: options.outPath,
      headerPath: options.headerOutPath,
      llBytes: Buffer.byteLength(ll, "utf8"),
      clangVersion: tc.clangVersion ?? "clang",
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
