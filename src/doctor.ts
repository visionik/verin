/**
 * Zero-dependency Verin Environment, Toolchain & Project Health Check (`verin doctor`).
 *
 * Inspects Node.js runtime (`>=22`, `node:sqlite`, `WebAssembly`), the precompiled
 * Fast i64 WASM runtime (`runtime/verin_rt.wasm`), the optional LLVM Native toolchain
 * (`clang` + LTO), executes a live multi-engine smoke test (Safe WASM + Fast i64 WASM +
 * `verifyWasm`), and optionally scans a project directory for `.verin` files to check
 * and formally verify.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { check } from "./checker.ts";
import { initMachine } from "./host.ts";
import { resolveProgramImports } from "./modules.ts";
import { detectLlvmToolchain } from "./native-build.ts";
import { parse } from "./parser.ts";
import { verifyWasm } from "./verify.ts";
import { emitWasm } from "./wasm-emit.ts";
import { emitWasmRt } from "./wasm-rt-emit.ts";

export type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorStatus;
  detail: string;
  hint?: string;
}

export interface DoctorFileResult {
  file: string;
  ok: boolean;
  errors: number;
  warnings: number;
  capabilities: string[];
  verified?: boolean;
  verifyDetail?: string;
  firstError?: string;
}

export interface DoctorOptions {
  dir?: string;
  scanFiles?: boolean;
  verifyFiles?: boolean;
  maxFiles?: number;
}

export interface DoctorReport {
  ok: boolean;
  durationMs: number;
  nodeVersion: string;
  checks: DoctorCheckItem[];
  files: DoctorFileResult[];
  summary: {
    passed: number;
    warnings: number;
    failed: number;
    filesScanned: number;
    filesOk: number;
    filesFailed: number;
    filesVerified: number;
  };
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".next", "target"]);
const VERIFY_PURE_CAPS = new Set(["data", "json", "math", "bytes", "path", "ip", "glob", "map", "crypto"]);

function findVerinFiles(rootDir: string, maxFiles: number): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (out.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
        walk(join(dir, ent.name));
      } else if (ent.isFile() && ent.name.endsWith(".verin")) {
        out.push(join(dir, ent.name));
      }
    }
  };
  walk(rootDir);
  return out;
}

export function runDoctor(options: DoctorOptions = {}): DoctorReport {
  const t0 = performance.now();
  const checks: DoctorCheckItem[] = [];
  const nodeVersion = process.version;

  // 1. Node.js version >= 22
  const major = Number(nodeVersion.replace(/^v/, "").split(".")[0] ?? 0);
  checks.push({
    id: "node",
    label: "Node.js Runtime",
    status: major >= 22 ? "pass" : "fail",
    detail: `${nodeVersion} (${process.platform}/${process.arch})`,
    ...(major < 22 ? { hint: "Upgrade to Node.js 22+ for built-in node:sqlite and WebAssembly support." } : {}),
  });

  // 2. Built-in node:sqlite durability engine
  try {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);");
    const row = db.prepare("SELECT x FROM t").get() as { x: number } | undefined;
    db.close();
    checks.push({
      id: "sqlite",
      label: "Built-in node:sqlite",
      status: row?.x === 1 ? "pass" : "fail",
      detail: row?.x === 1 ? "DatabaseSync ready (zero-dep durable worker supported)" : "Unexpected query result",
    });
  } catch (err: any) {
    checks.push({
      id: "sqlite",
      label: "Built-in node:sqlite",
      status: "fail",
      detail: err?.message ?? String(err),
      hint: "Requires Node.js 22.5+ with built-in node:sqlite.",
    });
  }

  // 3. Precompiled Fast i64 WASM runtime (runtime/verin_rt.wasm)
  const here = dirname(fileURLToPath(import.meta.url));
  const rtWasmPath = resolve(here, "..", "runtime", "verin_rt.wasm");
  if (existsSync(rtWasmPath)) {
    try {
      const bytes = readFileSync(rtWasmPath);
      new WebAssembly.Module(bytes);
      checks.push({
        id: "wasm-rt",
        label: "Fast i64 WASM Runtime",
        status: "pass",
        detail: `${(bytes.byteLength / 1024).toFixed(1)} KB (runtime/verin_rt.wasm valid)`,
      });
    } catch (err: any) {
      checks.push({
        id: "wasm-rt",
        label: "Fast i64 WASM Runtime",
        status: "fail",
        detail: `Invalid runtime/verin_rt.wasm: ${err?.message ?? String(err)}`,
        hint: "Rebuild via `bash scripts/build-wasm-rt.sh`.",
      });
    }
  } else {
    checks.push({
      id: "wasm-rt",
      label: "Fast i64 WASM Runtime",
      status: "fail",
      detail: `Missing ${rtWasmPath}`,
      hint: "Reinstall verin-lang or run `bash scripts/build-wasm-rt.sh`.",
    });
  }

  // 4. Optional LLVM Native Toolchain (clang + LTO)
  const llvm = detectLlvmToolchain();
  if (llvm.available) {
    checks.push({
      id: "llvm",
      label: "LLVM Native Toolchain",
      status: "pass",
      detail: `${llvm.clangVersion ?? "clang"} (lto=${llvm.hasLld ? "full/thin via lld" : "thin/off"})`,
    });
  } else {
    checks.push({
      id: "llvm",
      label: "LLVM Native Toolchain",
      status: "warn",
      detail: "clang not found (optional; Safe WASM & Fast i64 WASM work zero-dep without clang)",
      hint: "Install clang + lld to enable `--target native` Full-LTO native executables.",
    });
  }

  // 5. Live End-to-End Compiler + VM + Model Checker Smoke Test (exercises v0.6.0 SCXML + bitset)
  const smokeSrc = `
bitset Flags : u8 { ready }
var flags: Flags = Flags.NONE
invariant !(inState(done) && !flags.ready)
eventually inState(done)
view answer(n: int): int = n * 2
initial state work {
  initial state init {
    on finish { flags.ready = true } -> done
  }
}
final state done
`;
  try {
    const sm0 = performance.now();
    const ast = parse(smokeSrc);
    const checked = check(ast);
    const safeWasm = emitWasm(checked, { mode: "safe" });
    const fastWasm = emitWasmRt(checked, { mode: "fast" }).wasm;
    const rSafe = initMachine(safeWasm);
    const rFast = initMachine(fastWasm);
    const proof = verifyWasm(safeWasm, { maxDepth: 6, maxStates: 100 });
    const smMs = performance.now() - sm0;
    const ok = rSafe.ok && rFast.ok && proof.ok && safeWasm.byteLength > 0 && fastWasm.byteLength > 0;
    checks.push({
      id: "smoke",
      label: "Compiler, WASM VM & Verifier",
      status: ok ? "pass" : "fail",
      detail: ok
        ? `Safe WASM (${safeWasm.byteLength} B) + Fast i64 WASM (${fastWasm.byteLength} B) + BFS verify OK in ${smMs.toFixed(1)}ms`
        : "Smoke check failed parity or verification",
    });
  } catch (err: any) {
    checks.push({
      id: "smoke",
      label: "Compiler, WASM VM & Verifier",
      status: "fail",
      detail: err?.message ?? String(err),
    });
  }

  // 6. Optional project `.verin` scan
  const files: DoctorFileResult[] = [];
  if (options.scanFiles !== false && options.dir) {
    const scanRoot = resolve(options.dir);
    if (existsSync(scanRoot) && statSync(scanRoot).isDirectory()) {
      const found = findVerinFiles(scanRoot, options.maxFiles ?? 200);
      for (const absPath of found) {
        const rel = relative(scanRoot, absPath) || absPath;
        try {
          const src = readFileSync(absPath, "utf8");
          const ast = resolveProgramImports(parse(src), { baseDir: dirname(absPath) });
          const checked = check(ast);
          const errs = checked.diagnostics.filter((d) => d.severity === "error");
          const warns = checked.diagnostics.filter((d) => d.severity === "warning");
          const caps = [...checked.manifest.capabilities];
          const item: DoctorFileResult = {
            file: rel,
            ok: errs.length === 0,
            errors: errs.length,
            warnings: warns.length,
            capabilities: caps,
            ...(errs[0] ? { firstError: errs[0].message } : {}),
          };
          if (
            options.verifyFiles &&
            errs.length === 0 &&
            checked.program.flows.length === 0 &&
            checked.states.length > 0 &&
            ((checked.program.invariants?.length ?? 0) > 0 ||
              (checked.program.eventuallyProps?.length ?? 0) > 0 ||
              (checked.program.ensures?.length ?? 0) > 0) &&
            caps.every((c) => VERIFY_PURE_CAPS.has(c))
          ) {
            const wasm = emitWasm(checked, { mode: "safe" });
            const proof = verifyWasm(wasm, { maxDepth: 10, maxStates: 600 });
            item.verified = proof.ok;
            item.verifyDetail = proof.ok
              ? `${proof.statesExplored} states verified`
              : (proof.violation?.message ?? "verification failed");
            if (!proof.ok) item.ok = false;
          }
          files.push(item);
        } catch (err: any) {
          files.push({
            file: rel,
            ok: false,
            errors: 1,
            warnings: 0,
            capabilities: [],
            firstError: err?.message ?? String(err),
          });
        }
      }
    }
  }

  const passed = checks.filter((c) => c.status === "pass").length;
  const warnings = checks.filter((c) => c.status === "warn").length;
  const failed = checks.filter((c) => c.status === "fail").length;
  const filesOk = files.filter((f) => f.ok).length;
  const filesFailed = files.filter((f) => !f.ok).length;
  const filesVerified = files.filter((f) => f.verified === true).length;

  return {
    ok: failed === 0 && filesFailed === 0,
    durationMs: Math.round((performance.now() - t0) * 10) / 10,
    nodeVersion,
    checks,
    files,
    summary: {
      passed,
      warnings,
      failed,
      filesScanned: files.length,
      filesOk,
      filesFailed,
      filesVerified,
    },
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`Verin Doctor (${report.durationMs.toFixed(1)}ms)`);
  lines.push("=".repeat(64));
  for (const c of report.checks) {
    const tag = c.status === "pass" ? "[PASS]" : c.status === "warn" ? "[WARN]" : "[FAIL]";
    lines.push(`${tag} ${c.label.padEnd(28)} ${c.detail}`);
    if (c.hint) lines.push(`       Hint: ${c.hint}`);
  }
  if (report.files.length > 0) {
    lines.push("-".repeat(64));
    lines.push(
      `Workspace .verin files: ${report.summary.filesOk}/${report.summary.filesScanned} OK` +
        (report.summary.filesVerified > 0 ? `, ${report.summary.filesVerified} formally verified` : ""),
    );
    for (const f of report.files) {
      if (!f.ok) {
        lines.push(`  [FAIL] ${f.file}: ${f.firstError ?? f.verifyDetail ?? "check failed"}`);
      } else if (f.verified) {
        lines.push(`  [PASS] ${f.file} (${f.verifyDetail})`);
      }
    }
  }
  lines.push("=".repeat(64));
  lines.push(
    report.ok
      ? `Overall: HEALTHY (${report.summary.passed} passed, ${report.summary.warnings} warnings)`
      : `Overall: ISSUES FOUND (${report.summary.failed} check failures, ${report.summary.filesFailed} file failures)`,
  );
  return lines.join("\n") + "\n";
}
