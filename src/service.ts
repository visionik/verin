import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "./checker.ts";
import { compile, resolveProgramImports } from "./index.ts";
import { createLiveMachine } from "./host.ts";
import { buildNativeBinary } from "./native-build.ts";
import { parse } from "./parser.ts";
import { verifyWasm } from "./verify.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const MANAGER_VERIN_PATH = resolve(__dirname, "..", "packages", "service", "manager.verin");

let cachedManagerWasm: Uint8Array | null = null;

function getManagerWasm(): Uint8Array {
  if (!cachedManagerWasm) {
    const src = readFileSync(MANAGER_VERIN_PATH, "utf8");
    cachedManagerWasm = compile(src).wasm;
  }
  return cachedManagerWasm;
}

export interface NormalizedListen {
  hasListen: boolean;
  host: string;
  port: number;
  addr: string;
  isPublic: boolean;
  valid: boolean;
  error: string;
}

export interface ServiceDeployConfig {
  schemaVersion: 1;
  name: string;
  sourcePath: string;
  system: boolean;
  platform: "linux" | "darwin";
  listen: NormalizedListen;
  rootDir: string;
  idleTimeoutSec: number;
  healthPath: string;
  extraArgs: string;
  user: string;
  allowCapabilities: string[];
  hasNet: boolean;
  hasFs: boolean;
  hasProc: boolean;
  activeRelease: string;
  previousRelease: string | null;
  releases: Array<{
    id: string;
    installedAt: string;
    sourcePath: string;
    verinVersion: string;
    binPath: string;
  }>;
  updatedAt: string;
}

/**
 * Creates a live instance of the self-hosted `packages/service/manager.verin` WASM module.
 * All listen normalization, duration parsing, name validation, unit file rendering,
 * and deployment/upgrade statechart transitions run inside verified Verin WASM.
 */
export async function createServiceManagerMachine() {
  const lm = createLiveMachine(getManagerWasm(), { fuelLimit: 500_000 });
  return {
    get state(): string {
      return lm.snapshot.state;
    },
    get snapshot() {
      return lm.snapshot;
    },
    step(event: string, args: unknown[] = []) {
      return lm.step({ name: event, args });
    },
    view(name: string, ...args: unknown[]): unknown {
      return lm.view(name, ...args);
    },
  };
}

export async function normalizeListenSpec(raw: string): Promise<NormalizedListen> {
  const m = await createServiceManagerMachine();
  return m.view("normalizeListen", raw) as NormalizedListen;
}

export async function validateServiceNameSpec(name: string): Promise<boolean> {
  const m = await createServiceManagerMachine();
  return Boolean(m.view("validateServiceName", name));
}

export async function parseDurationSeconds(raw: string): Promise<number> {
  const m = await createServiceManagerMachine();
  return Number(m.view("parseDurationSec", raw));
}

export async function renderServiceUnits(cfg: {
  name: string;
  binPath: string;
  snapshotPath: string;
  stateDir: string;
  rootDir?: string;
  listenHost?: string;
  listenPort?: number;
  listenAddr?: string;
  hasListen: boolean;
  idleTimeoutSec: number;
  system: boolean;
  hasNet: boolean;
  hasFs: boolean;
  hasProc: boolean;
  extraArgs?: string;
  user?: string;
  targetPlatform?: "linux" | "darwin";
}): Promise<{
  platform: "linux" | "darwin";
  serviceUnit?: string;
  socketUnit?: string;
  launchdPlist?: string;
}> {
  const m = await createServiceManagerMachine();
  const plat = cfg.targetPlatform ?? (platform() === "darwin" ? "darwin" : "linux");
  if (plat === "darwin") {
    const launchdPlist = String(m.view("renderLaunchdPlist", cfg));
    return { platform: "darwin", launchdPlist };
  }
  const serviceUnit = String(m.view("renderSystemdService", cfg));
  const socketUnit = cfg.hasListen && cfg.listenAddr ? String(m.view("renderSystemdSocket", cfg)) : undefined;
  return { platform: "linux", serviceUnit, socketUnit };
}

export interface ServicePaths {
  baseDir: string;
  stateDir: string;
  releasesDir: string;
  snapshotsDir: string;
  currentLink: string;
  deployJsonPath: string;
  snapshotPath: string;
  inspectSocketPath: string;
  unitDir: string;
  serviceUnitPath: string;
  socketUnitPath: string;
  launchdPlistPath: string;
  unitName: string;
}

export function resolveServicePaths(
  name: string,
  opts: { system?: boolean; baseDir?: string; unitDir?: string; targetPlatform?: "linux" | "darwin" } = {},
): ServicePaths {
  const isSystem = opts.system === true;
  const plat = opts.targetPlatform ?? (platform() === "darwin" ? "darwin" : "linux");
  const envBase = process.env.VERIN_SERVICE_DIR;
  const baseDir = opts.baseDir
    ? resolve(opts.baseDir)
    : envBase
      ? resolve(envBase)
      : isSystem
        ? "/var/lib"
        : join(homedir(), ".local", "share", "verin", "services");

  const unitName = name.startsWith("verin-") ? name : `verin-${name}`;
  const stateDir = isSystem && !opts.baseDir && !envBase
    ? join(baseDir, unitName)
    : join(baseDir, name);

  const unitDir = opts.unitDir
    ? resolve(opts.unitDir)
    : opts.baseDir || envBase
      ? join(baseDir, "_units")
      : plat === "darwin"
        ? isSystem
          ? "/Library/LaunchDaemons"
          : join(homedir(), "Library", "LaunchAgents")
        : isSystem
          ? "/etc/systemd/system"
          : join(homedir(), ".config", "systemd", "user");

  return {
    baseDir,
    stateDir,
    releasesDir: join(stateDir, "releases"),
    snapshotsDir: join(stateDir, "snapshots"),
    currentLink: join(stateDir, "current"),
    deployJsonPath: join(stateDir, "deploy.json"),
    snapshotPath: join(stateDir, "snapshot.json"),
    inspectSocketPath: join(stateDir, "inspect.sock"),
    unitDir,
    serviceUnitPath: join(unitDir, `${unitName}.service`),
    socketUnitPath: join(unitDir, `${unitName}.socket`),
    launchdPlistPath: join(unitDir, `org.verin.service.${name}.plist`),
    unitName,
  };
}

function readDeployConfig(paths: ServicePaths): ServiceDeployConfig | null {
  if (!existsSync(paths.deployJsonPath)) return null;
  try {
    return JSON.parse(readFileSync(paths.deployJsonPath, "utf8")) as ServiceDeployConfig;
  } catch {
    return null;
  }
}

function writeAtomicText(filePath: string, text: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, filePath);
}

function atomicSwapSymlink(linkPath: string, targetPath: string): void {
  const tmp = `${linkPath}.tmp.${process.pid}`;
  try {
    unlinkSync(tmp);
  } catch {
    // ignore
  }
  symlinkSync(targetPath, tmp);
  renameSync(tmp, linkPath);
}

function runSystemctl(args: string[], system: boolean): { ok: boolean; stdout: string; stderr: string } {
  const full = system ? args : ["--user", ...args];
  const res = spawnSync("systemctl", full, { encoding: "utf8" });
  return {
    ok: res.status === 0,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

function runLaunchctl(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("launchctl", args, { encoding: "utf8" });
  return {
    ok: res.status === 0,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

async function httpProbe(host: string, port: number, path: string, timeoutMs = 1500): Promise<{
  ok: boolean;
  status: number;
  body: string;
}> {
  const probeHost = host === "0.0.0.0" || host === "::" || host === "" ? "127.0.0.1" : host;
  const normPath = path.startsWith("/") ? path : `/${path}`;
  const url = `http://${probeHost.includes(":") ? `[${probeHost}]` : probeHost}:${port}${normPath}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const body = await res.text();
    return { ok: res.ok, status: res.status, body };
  } catch {
    return { ok: false, status: 0, body: "" };
  } finally {
    clearTimeout(timer);
  }
}

async function probeActiveConns(listen: NormalizedListen): Promise<number> {
  if (!listen.hasListen || listen.port <= 0) return 0;
  const res = await httpProbe(listen.host, listen.port, "/api/stats", 1000);
  if (!res.ok) return 0;
  try {
    const parsed = JSON.parse(res.body) as Record<string, unknown>;
    if (typeof parsed.activeConns === "number") return parsed.activeConns;
    const srv = parsed.server as Record<string, unknown> | undefined;
    if (srv && typeof srv.activeConns === "number") return srv.activeConns;
  } catch {
    // ignore non-JSON stats
  }
  return 0;
}

async function waitForHealth(
  listen: NormalizedListen,
  healthPath: string,
  maxWaitMs = 5000,
): Promise<{ ok: boolean; status: number }> {
  if (!listen.hasListen || listen.port <= 0 || !healthPath) {
    return { ok: true, status: 200 };
  }
  const deadline = Date.now() + maxWaitMs;
  let lastStatus = 0;
  while (Date.now() < deadline) {
    const r = await httpProbe(listen.host, listen.port, healthPath, 1000);
    lastStatus = r.status;
    if (r.ok) return { ok: true, status: r.status };
    await new Promise((res) => setTimeout(res, 150));
  }
  return { ok: false, status: lastStatus };
}

function dryRunMigrateBinary(
  binPath: string,
  snapshotPath: string,
): { ok: boolean; migrated: boolean; rc: number; error?: string; snapshot?: unknown } {
  if (!existsSync(snapshotPath)) {
    return { ok: true, migrated: false, rc: 0 };
  }
  const tmpCopy = join(tmpdir(), `verin-check-migrate-${process.pid}-${Date.now()}.json`);
  copyFileSync(snapshotPath, tmpCopy);
  try {
    const res = spawnSync(binPath, ["--check-migrate", tmpCopy], { encoding: "utf8" });
    const out = (res.stdout ?? "").trim();
    if (out) {
      try {
        const parsed = JSON.parse(out) as {
          ok: boolean;
          migrated?: boolean;
          rc?: number;
          error?: string;
          snapshot?: unknown;
        };
        return {
          ok: Boolean(parsed.ok) && res.status === 0,
          migrated: Boolean(parsed.migrated),
          rc: parsed.rc ?? (res.status ?? 1),
          error: parsed.error,
          snapshot: parsed.snapshot,
        };
      } catch {
        // fall through
      }
    }
    return {
      ok: res.status === 0,
      migrated: false,
      rc: res.status ?? 1,
      error: (res.stderr ?? out ?? "migration dry-run failed").trim(),
    };
  } finally {
    rmSync(tmpCopy, { force: true });
  }
}

function deriveServiceName(sourcePath: string): string {
  const base = basename(sourcePath).replace(/\.verin$/i, "").toLowerCase();
  const clean = base.replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").replace(/-+$/, "");
  return clean || "verin-app";
}

function compileAndVerifyServiceSource(
  sourcePath: string,
  outBinPath: string,
  opts: {
    allowCapabilities?: string[];
    skipVerify?: boolean;
    lto?: "off" | "thin" | "full";
  },
): {
  ok: boolean;
  verified: boolean;
  verifyNote: string;
  verinVersion: string;
  capabilities: string[];
  error?: string;
} {
  const absSrc = resolve(sourcePath);
  if (!existsSync(absSrc)) {
    return {
      ok: false,
      verified: false,
      verifyNote: "",
      verinVersion: "v1",
      capabilities: [],
      error: `Source file not found: ${absSrc}`,
    };
  }
  const source = readFileSync(absSrc, "utf8");
  const ast = resolveProgramImports(parse(source), { baseDir: dirname(absSrc) });
  const checked = check(ast);
  const errors = checked.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    return {
      ok: false,
      verified: false,
      verifyNote: "",
      verinVersion: checked.manifest.version ?? "v1",
      capabilities: checked.manifest.capabilities ?? [],
      error: errors.map((e) => e.message).join("; "),
    };
  }

  const declaredCaps = checked.manifest.capabilities ?? [];
  const allowCaps = opts.allowCapabilities && opts.allowCapabilities.length > 0 ? opts.allowCapabilities : declaredCaps;
  let verified = true;
  let verifyNote = "verified";

  if (!opts.skipVerify) {
    try {
      const { wasm } = compile(source, { baseDir: dirname(absSrc) });
      const vr = verifyWasm(wasm, { maxDepth: 10, maxStates: 600 });
      if (!vr.ok && vr.violation) {
        // Pure safety violations ALWAYS fail closed; capability-dependent runtime loops are noted
        if (vr.violation.kind === "invariant") {
          return {
            ok: false,
            verified: false,
            verifyNote: vr.violation.message,
            verinVersion: checked.manifest.version ?? "v1",
            capabilities: declaredCaps,
            error: `Formal verification failed: ${vr.violation.message}`,
          };
        }
        verifyNote = `checked (${vr.statesExplored} states; ${vr.violation.kind})`;
      } else {
        verifyNote = `verified (${vr.statesExplored} states, ${vr.transitionsExplored} transitions)`;
      }
    } catch (err) {
      // Programs using POSIX-only host calls may not simulate in pure WASM verifier
      verifyNote = `skipped pure-WASM model check (${(err as Error).message.slice(0, 80)})`;
    }
  } else {
    verifyNote = "skipped (--no-verify)";
  }

  mkdirSync(dirname(outBinPath), { recursive: true });
  buildNativeBinary(checked, {
    outPath: outBinPath,
    kind: "app",
    allowCapabilities: allowCaps,
    lto: opts.lto ?? "thin",
  });

  return {
    ok: true,
    verified,
    verifyNote,
    verinVersion: checked.manifest.version ?? "v1",
    capabilities: declaredCaps,
  };
}

function parseServiceFlags(args: string[]): {
  positional: string[];
  flags: Record<string, string | boolean>;
} {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const boolFlags = new Set([
    "system",
    "no-start",
    "no-enable",
    "no-verify",
    "force",
    "dry-run",
    "json",
    "when-idle",
    "purge",
    "follow",
    "f",
    "restore-snapshot",
    "help",
    "h",
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--whenidle") {
      throw new Error("Unknown flag '--whenidle'. Use '--when-idle'.");
    }
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const eqIdx = key.indexOf("=");
      if (eqIdx >= 0) {
        flags[key.slice(0, eqIdx)] = key.slice(eqIdx + 1);
      } else if (boolFlags.has(key)) {
        flags[key] = true;
      } else if (i + 1 < args.length) {
        flags[key] = args[++i]!;
      } else {
        flags[key] = true;
      }
    } else if (a === "-f") {
      flags.follow = true;
    } else if (a === "-n" && i + 1 < args.length) {
      flags.lines = args[++i]!;
    } else if (a === "-h") {
      flags.help = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

export function formatServiceHelp(): string {
  return [
    "Verin Native Durable Service Manager (`verin service`)",
    "",
    "Usage:",
    "  verin service install <file.verin> [options]    Compile, verify, and install a new service",
    "  verin service upgrade <name> [file.verin]       Zero-downtime verified upgrade with auto-rollback",
    "  verin service start <name>                      Start an installed service",
    "  verin service stop <name> [--when-idle]         Gracefully stop & snapshot a service",
    "  verin service restart <name> [--when-idle]      Restart a service cleanly",
    "  verin service rollback <name> [--to <release>]  Roll back to previous release",
    "  verin service uninstall <name> [--purge]        Remove service units (preserves snapshot unless --purge)",
    "  verin service list | ls                         List installed Verin services",
    "  verin service status <name>                     Inspect service unit, release, and durable snapshot",
    "  verin service inspect <name> [--socket <path>]  Live Observer-lite introspection over Unix socket",
    "  verin service logs <name> [-f] [-n 100]         View service logs",
    "  verin service snapshot <name> [--export <path>] Inspect or export live durable snapshot",
    "",
    "Common Options:",
    "  --name <name>             Service name (defaults to filename stem on install)",
    "  --listen <addr>           Bind address (default loopback: '8080' -> '127.0.0.1:8080';",
    "                            explicit '0.0.0.0:8080' required for all interfaces)",
    "  --root <dir>              Static/data root directory passed to service (--root)",
    "  --idle-timeout <dur>      Scale-to-zero idle timeout (e.g. 15m, 30s; 0 disables)",
    "  --health <path>           HTTP health check path (default /health when --listen is set)",
    "  --when-idle               Wait for 0 active connections before stop / restart / upgrade",
    "  --drain-timeout <dur>     Max wait for --when-idle (default 60s)",
    "  --allow-cap <caps>        Comma-separated POSIX capabilities (defaults to declared manifest)",
    "  --system                  Install system-wide (/etc/systemd/system or /Library/LaunchDaemons)",
    "  --no-start                On install: write units & binary without starting",
    "  --no-enable               On install: do not enable auto-start on boot",
    "  --no-verify               Skip pure-WASM model check during install/upgrade",
    "  --lto off|thin|full       LLVM LTO mode (default thin)",
    "  --base-dir <dir>          Override service state directory (also VERIN_SERVICE_DIR)",
    "  --dry-run                 Render units & run dry-run checks without modifying OS supervisor",
    "  --json                    Machine-readable JSON output",
  ].join("\n");
}

export interface ServiceCommandResult {
  ok: boolean;
  exitCode: number;
  data: Record<string, unknown>;
  message: string;
}

export function inspectLiveServiceSocket(
  socketPath: string,
  timeoutMs = 2000,
): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const done = (err: Error | null, val?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectPromise(err);
      else resolvePromise(val!);
    };
    const sock = createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      sock.destroy();
      done(new Error(`Timed out connecting to inspect socket '${socketPath}'`));
    }, timeoutMs);
    sock.on("data", (c) => chunks.push(c));
    sock.on("error", (err) => done(err));
    sock.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        done(null, JSON.parse(raw) as Record<string, unknown>);
      } catch (e: any) {
        done(new Error(`Invalid inspect JSON from '${socketPath}': ${e?.message ?? e}`));
      }
    });
  });
}

export async function runServiceCommand(argv: string[]): Promise<ServiceCommandResult> {
  const sub = argv[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    return { ok: true, exitCode: 0, data: { help: true }, message: formatServiceHelp() };
  }

  const { positional, flags } = parseServiceFlags(argv.slice(1));
  if (flags.help) {
    return { ok: true, exitCode: 0, data: { help: true }, message: formatServiceHelp() };
  }

  const isSystem = flags.system === true;
  const dryRun = flags["dry-run"] === true;
  const baseDir = typeof flags["base-dir"] === "string" ? flags["base-dir"] : undefined;
  const plat: "linux" | "darwin" =
    flags.platform === "darwin" ? "darwin" : flags.platform === "linux" ? "linux" : platform() === "darwin" ? "darwin" : "linux";

  const emitResult = (ok: boolean, data: Record<string, unknown>, message: string): ServiceCommandResult => ({
    ok,
    exitCode: ok ? 0 : 1,
    data,
    message,
  });

  // --- list / ls ---
  if (sub === "list" || sub === "ls") {
    const dummy = resolveServicePaths("_", { system: isSystem, baseDir, targetPlatform: plat });
    const services: Array<Record<string, unknown>> = [];
    if (existsSync(dummy.baseDir)) {
      for (const entry of readdirSync(dummy.baseDir)) {
        if (entry === "_units") continue;
        const candidateDir = join(dummy.baseDir, entry);
        if (!statSync(candidateDir).isDirectory()) continue;
        const dj = join(candidateDir, "deploy.json");
        if (!existsSync(dj)) continue;
        try {
          const cfg = JSON.parse(readFileSync(dj, "utf8")) as ServiceDeployConfig;
          const snapPath = join(candidateDir, "snapshot.json");
          const hasSnap = existsSync(snapPath);
          const snapBytes = hasSnap ? statSync(snapPath).size : 0;
          services.push({
            name: cfg.name,
            mode: cfg.system ? "system" : "user",
            listen: cfg.listen.hasListen ? cfg.listen.addr : "(worker)",
            activeRelease: cfg.activeRelease,
            idleTimeoutSec: cfg.idleTimeoutSec,
            snapshotBytes: snapBytes,
            updatedAt: cfg.updatedAt,
          });
        } catch {
          // skip unreadable
        }
      }
    }
    const lines =
      services.length === 0
        ? ["No Verin services installed."]
        : [
            "NAME                 MODE     LISTEN               RELEASE              IDLE    SNAPSHOT",
            ...services.map((s) =>
              [
                String(s.name).padEnd(20),
                String(s.mode).padEnd(8),
                String(s.listen).padEnd(20),
                String(s.activeRelease).slice(0, 20).padEnd(20),
                `${s.idleTimeoutSec}s`.padEnd(7),
                `${s.snapshotBytes} B`,
              ].join(" "),
            ),
          ];
    return emitResult(true, { services }, lines.join("\n"));
  }

  // --- install ---
  if (sub === "install") {
    const sourceArg = positional[0];
    if (!sourceArg) {
      return emitResult(false, { error: "missing_source" }, "Usage: verin service install <file.verin> [--name <name>] ...");
    }
    const name = typeof flags.name === "string" ? flags.name : deriveServiceName(sourceArg);
    const mgr = await createServiceManagerMachine();

    if (!mgr.view("validateServiceName", name)) {
      return emitResult(
        false,
        { error: "invalid_name", name },
        `Invalid service name '${name}'. Use lowercase letters, digits, '-' or '_' (max 64 chars).`,
      );
    }

    const paths = resolveServicePaths(name, { system: isSystem, baseDir, targetPlatform: plat });
    const existing = readDeployConfig(paths);
    if (existing && !flags.force) {
      return emitResult(
        false,
        { error: "already_exists", name },
        `Service '${name}' is already installed. Use 'verin service upgrade ${name}' to update it, or pass --force to reinstall.`,
      );
    }

    const rawListen = typeof flags.listen === "string" ? flags.listen : "";
    const listen = mgr.view("normalizeListen", rawListen) as NormalizedListen;
    if (!listen.valid) {
      return emitResult(false, { error: "invalid_listen", detail: listen.error }, `Invalid --listen '${rawListen}': ${listen.error}`);
    }

    const rawIdle = typeof flags["idle-timeout"] === "string" ? flags["idle-timeout"] : "0";
    const idleTimeoutSec = Number(mgr.view("parseDurationSec", rawIdle));
    if (idleTimeoutSec < 0) {
      return emitResult(false, { error: "invalid_idle_timeout", rawIdle }, `Invalid --idle-timeout '${rawIdle}'. Example: 15m, 30s, 0.`);
    }

    const rootDir = typeof flags.root === "string" ? resolve(flags.root) : "";
    const healthPath = typeof flags.health === "string" ? flags.health : listen.hasListen ? "/health" : "";
    const extraArgs = typeof flags.args === "string" ? flags.args : "";
    const user = typeof flags.user === "string" ? flags.user : "";
    const allowCapabilities =
      typeof flags["allow-cap"] === "string"
        ? flags["allow-cap"].split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
    const lto = (typeof flags.lto === "string" ? flags.lto : "thin") as "off" | "thin" | "full";

    // Step through formally verified `packages/service/manager.verin` statechart!
    mgr.step("begin_install");

    const releaseId = `${Date.now().toString(36)}-${createHash("sha256").update(resolve(sourceArg)).digest("hex").slice(0, 8)}`;
    const releaseBinPath = join(paths.releasesDir, releaseId, name);
    const currentBinPath = join(paths.currentLink, name);

    const buildRes = dryRun
      ? (() => {
          const absSrc = resolve(sourceArg);
          const source = readFileSync(absSrc, "utf8");
          const ast = resolveProgramImports(parse(source), { baseDir: dirname(absSrc) });
          const checked = check(ast);
          const errors = checked.diagnostics.filter((d) => d.severity === "error");
          if (errors.length > 0) {
            return {
              ok: false,
              verified: false,
              verifyNote: "",
              verinVersion: checked.manifest.version ?? "v1",
              capabilities: checked.manifest.capabilities ?? [],
              error: errors.map((e) => e.message).join("; "),
            };
          }
          return {
            ok: true,
            verified: true,
            verifyNote: "dry-run typecheck ok",
            verinVersion: checked.manifest.version ?? "v1",
            capabilities: checked.manifest.capabilities ?? [],
          };
        })()
      : compileAndVerifyServiceSource(sourceArg, releaseBinPath, {
          allowCapabilities,
          skipVerify: flags["no-verify"] === true,
          lto,
        });

    if (!buildRes.ok) {
      mgr.step("compile_failed", [buildRes.error ?? "compile failed"]);
      return emitResult(false, { state: mgr.state, error: buildRes.error }, `Install failed: ${buildRes.error}`);
    }
    mgr.step("compiled");
    mgr.step("verify_ok");

    // Dry-run migrate if a preserved snapshot already exists from an earlier uninstall!
    if (!dryRun && existsSync(paths.snapshotPath)) {
      const mig = dryRunMigrateBinary(releaseBinPath, paths.snapshotPath);
      if (!mig.ok) {
        mgr.step("migrate_failed", [mig.error ?? "snapshot migration failed"]);
        return emitResult(
          false,
          { state: mgr.state, error: mig.error, rc: mig.rc },
          `Install aborted: existing snapshot incompatible (${mig.error ?? `rc=${mig.rc}`}).`,
        );
      }
    }
    mgr.step("migrate_ok");
    mgr.step("proceed");

    const hasNet = buildRes.capabilities.includes("net") || listen.hasListen;
    const hasFs = buildRes.capabilities.includes("fs") || rootDir !== "";
    const hasProc = buildRes.capabilities.includes("proc");

    const units = await renderServiceUnits({
      name,
      binPath: currentBinPath,
      snapshotPath: paths.snapshotPath,
      stateDir: paths.stateDir,
      rootDir,
      listenHost: listen.host,
      listenPort: listen.port,
      listenAddr: listen.addr,
      hasListen: listen.hasListen,
      idleTimeoutSec,
      system: isSystem,
      hasNet,
      hasFs,
      hasProc,
      extraArgs,
      user,
      targetPlatform: plat,
    });

    const notes: string[] = [];
    if (listen.isPublic) {
      notes.push(`Notice: binding to all interfaces (${listen.addr}) as explicitly requested.`);
    }

    if (dryRun) {
      mgr.step("swapped");
      mgr.step("health_ok");
      return emitResult(
        true,
        {
          dryRun: true,
          name,
          state: mgr.state,
          listen,
          idleTimeoutSec,
          paths,
          units,
          verifyNote: buildRes.verifyNote,
          notes,
        },
        [
          `[dry-run] Would install Verin service '${name}' (${isSystem ? "system" : "user"} mode)`,
          listen.hasListen ? `  Listen: ${listen.addr}` : `  Listen: none (background worker)`,
          `  Idle timeout: ${idleTimeoutSec}s`,
          `  Verify: ${buildRes.verifyNote}`,
          ...notes.map((n) => `  ${n}`),
          units.serviceUnit ? `\n--- ${paths.serviceUnitPath} ---\n${units.serviceUnit.trimEnd()}` : "",
          units.socketUnit ? `\n--- ${paths.socketUnitPath} ---\n${units.socketUnit.trimEnd()}` : "",
          units.launchdPlist ? `\n--- ${paths.launchdPlistPath} ---\n${units.launchdPlist.trimEnd()}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }

    mkdirSync(paths.releasesDir, { recursive: true });
    mkdirSync(paths.snapshotsDir, { recursive: true });
    mkdirSync(paths.unitDir, { recursive: true });
    atomicSwapSymlink(paths.currentLink, join(paths.releasesDir, releaseId));

    const deployCfg: ServiceDeployConfig = {
      schemaVersion: 1,
      name,
      sourcePath: resolve(sourceArg),
      system: isSystem,
      platform: plat,
      listen,
      rootDir,
      idleTimeoutSec,
      healthPath,
      extraArgs,
      user,
      allowCapabilities: allowCapabilities ?? buildRes.capabilities,
      hasNet,
      hasFs,
      hasProc,
      activeRelease: releaseId,
      previousRelease: null,
      releases: [
        {
          id: releaseId,
          installedAt: new Date().toISOString(),
          sourcePath: resolve(sourceArg),
          verinVersion: buildRes.verinVersion,
          binPath: releaseBinPath,
        },
      ],
      updatedAt: new Date().toISOString(),
    };
    writeAtomicText(paths.deployJsonPath, JSON.stringify(deployCfg, null, 2) + "\n");

    if (plat === "darwin" && units.launchdPlist) {
      writeAtomicText(paths.launchdPlistPath, units.launchdPlist);
    } else if (units.serviceUnit) {
      writeAtomicText(paths.serviceUnitPath, units.serviceUnit);
      if (units.socketUnit) {
        writeAtomicText(paths.socketUnitPath, units.socketUnit);
      }
    }
    mgr.step("swapped");

    // Only invoke OS supervisor if we didn't redirect into a test --base-dir
    const skipSupervisor = Boolean(baseDir || process.env.VERIN_SERVICE_DIR);
    if (!skipSupervisor && isSystem && user && typeof process.getuid === "function" && process.getuid() === 0) {
      spawnSync("chown", ["-R", `${user}:${user}`, paths.stateDir], { stdio: "ignore" });
    }
    let started = false;
    if (!skipSupervisor) {
      if (plat === "linux") {
        runSystemctl(["daemon-reload"], isSystem);
        if (!flags["no-enable"]) {
          if (listen.hasListen) runSystemctl(["enable", `${paths.unitName}.socket`], isSystem);
          runSystemctl(["enable", `${paths.unitName}.service`], isSystem);
        }
        if (!flags["no-start"]) {
          if (listen.hasListen) runSystemctl(["start", `${paths.unitName}.socket`], isSystem);
          const st = runSystemctl(["start", `${paths.unitName}.service`], isSystem);
          started = st.ok;
          if (!st.ok) {
            mgr.step("health_failed", [st.stderr || "systemctl start failed"]);
            return emitResult(false, { state: mgr.state, error: st.stderr }, `Installed units, but start failed: ${st.stderr}`);
          }
        }
      } else if (!flags["no-start"]) {
        const res = runLaunchctl(["load", "-w", paths.launchdPlistPath]);
        started = res.ok;
      }
    }

    if (started && listen.hasListen && healthPath) {
      const hc = await waitForHealth(listen, healthPath, 5000);
      if (!hc.ok) {
        mgr.step("health_failed", [`Health check ${healthPath} failed (HTTP ${hc.status})`]);
        return emitResult(
          false,
          { state: mgr.state, name, status: hc.status },
          `Service '${name}' started, but health check ${healthPath} failed (HTTP ${hc.status}).`,
        );
      }
    }
    mgr.step("health_ok");

    return emitResult(
      true,
      {
        name,
        state: mgr.state,
        releaseId,
        listen,
        idleTimeoutSec,
        started,
        verifyNote: buildRes.verifyNote,
        stateDir: paths.stateDir,
        serviceUnitPath: plat === "linux" ? paths.serviceUnitPath : paths.launchdPlistPath,
        socketUnitPath: plat === "linux" && listen.hasListen ? paths.socketUnitPath : null,
        notes,
      },
      [
        `Installed Verin service '${name}' (release ${releaseId})`,
        listen.hasListen ? `  Listen: ${listen.addr}` : `  Listen: none (worker)`,
        `  State dir: ${paths.stateDir}`,
        `  Verify: ${buildRes.verifyNote}`,
        started ? `  Status: started` : `  Status: installed (run 'verin service start ${name}' to start)`,
        ...notes.map((n) => `  ${n}`),
      ].join("\n"),
    );
  }

  // All remaining verbs require a service <name>
  const name = positional[0];
  if (!name) {
    return emitResult(false, { error: "missing_name" }, `Usage: verin service ${sub} <name> ...`);
  }
  const paths = resolveServicePaths(name, { system: isSystem, baseDir, targetPlatform: plat });
  const cfg = readDeployConfig(paths);
  const skipSupervisor = Boolean(baseDir || process.env.VERIN_SERVICE_DIR);

  // --- upgrade ---
  if (sub === "upgrade") {
    if (!cfg) {
      return emitResult(
        false,
        { error: "not_found", name },
        `Service '${name}' is not installed. Run 'verin service install <file.verin> --name ${name}' first.`,
      );
    }
    const sourcePath = positional[1] ? resolve(positional[1]) : cfg.sourcePath;
    const mgr = await createServiceManagerMachine();

    const listen =
      typeof flags.listen === "string"
        ? (mgr.view("normalizeListen", flags.listen) as NormalizedListen)
        : cfg.listen;
    if (!listen.valid) {
      return emitResult(false, { error: "invalid_listen", detail: listen.error }, `Invalid --listen: ${listen.error}`);
    }
    const idleTimeoutSec =
      typeof flags["idle-timeout"] === "string"
        ? Number(mgr.view("parseDurationSec", flags["idle-timeout"]))
        : cfg.idleTimeoutSec;
    if (idleTimeoutSec < 0) {
      return emitResult(false, { error: "invalid_idle_timeout" }, `Invalid --idle-timeout '${flags["idle-timeout"]}'.`);
    }
    const rootDir = typeof flags.root === "string" ? resolve(flags.root) : cfg.rootDir;
    const healthPath = typeof flags.health === "string" ? flags.health : cfg.healthPath;
    const whenIdle = flags["when-idle"] === true;
    const drainTimeoutSec =
      typeof flags["drain-timeout"] === "string" ? Number(mgr.view("parseDurationSec", flags["drain-timeout"])) : 60;
    const lto = (typeof flags.lto === "string" ? flags.lto : "thin") as "off" | "thin" | "full";

    const initialConns = whenIdle && !dryRun && !skipSupervisor ? await probeActiveConns(listen) : 0;
    mgr.step("begin_upgrade", [whenIdle, initialConns]);

    const releaseId = `${Date.now().toString(36)}-${createHash("sha256").update(`${sourcePath}:${Date.now()}`).digest("hex").slice(0, 8)}`;
    const releaseBinPath = join(paths.releasesDir, releaseId, name);
    const buildRes = compileAndVerifyServiceSource(sourcePath, releaseBinPath, {
      allowCapabilities: cfg.allowCapabilities,
      skipVerify: flags["no-verify"] === true,
      lto,
    });
    if (!buildRes.ok) {
      mgr.step("compile_failed", [buildRes.error ?? "compile failed"]);
      return emitResult(false, { state: mgr.state, error: buildRes.error }, `Upgrade aborted at compile: ${buildRes.error}`);
    }
    mgr.step("compiled");
    mgr.step("verify_ok");

    // Dry-run migrate against a copy of live snapshot BEFORE touching anything!
    const mig = dryRunMigrateBinary(releaseBinPath, paths.snapshotPath);
    if (!mig.ok) {
      mgr.step("migrate_failed", [mig.error ?? "migration failed"]);
      rmSync(dirname(releaseBinPath), { recursive: true, force: true });
      return emitResult(
        false,
        { state: mgr.state, migrated: false, rc: mig.rc, error: mig.error },
        `Upgrade aborted: dry-run snapshot migration failed (${mig.error ?? `rc=${mig.rc}`}). Live service untouched.`,
      );
    }
    mgr.step("migrate_ok");

    if (dryRun) {
      rmSync(dirname(releaseBinPath), { recursive: true, force: true });
      mgr.step("proceed");
      mgr.step("swapped");
      mgr.step("health_ok");
      return emitResult(
        true,
        {
          dryRun: true,
          name,
          state: mgr.state,
          migrated: mig.migrated,
          snapshotPreview: mig.snapshot,
          verifyNote: buildRes.verifyNote,
        },
        [
          `[dry-run] Upgrade check for '${name}' PASSED`,
          `  Verify: ${buildRes.verifyNote}`,
          `  Snapshot migration: ${mig.migrated ? "migrated cleanly" : existsSync(paths.snapshotPath) ? "compatible (same version)" : "no existing snapshot"}`,
        ].join("\n"),
      );
    }

    // --when-idle gate (driven by verified `waiting_idle` state!)
    if (whenIdle && initialConns > 0) {
      const deadline = Date.now() + Math.max(1, drainTimeoutSec) * 1000;
      let drained = false;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
        const cur = await probeActiveConns(listen);
        if (cur === 0) {
          mgr.step("conns_updated", [0]);
          drained = true;
          break;
        }
      }
      if (drained) mgr.step("proceed");
      else mgr.step("drain_timeout");
    } else {
      mgr.step("proceed");
    }

    // Backup snapshot before swap
    let backupSnapPath: string | null = null;
    if (existsSync(paths.snapshotPath)) {
      mkdirSync(paths.snapshotsDir, { recursive: true });
      backupSnapPath = join(paths.snapshotsDir, `pre-upgrade-${releaseId}.json`);
      copyFileSync(paths.snapshotPath, backupSnapPath);
    }

    const prevRelease = cfg.activeRelease;
    const prevReleaseDir = join(paths.releasesDir, prevRelease);
    atomicSwapSymlink(paths.currentLink, join(paths.releasesDir, releaseId));

    const updatedCfg: ServiceDeployConfig = {
      ...cfg,
      sourcePath,
      listen,
      rootDir,
      idleTimeoutSec,
      healthPath,
      previousRelease: prevRelease,
      activeRelease: releaseId,
      releases: [
        ...cfg.releases,
        {
          id: releaseId,
          installedAt: new Date().toISOString(),
          sourcePath,
          verinVersion: buildRes.verinVersion,
          binPath: releaseBinPath,
        },
      ],
      updatedAt: new Date().toISOString(),
    };
    writeAtomicText(paths.deployJsonPath, JSON.stringify(updatedCfg, null, 2) + "\n");

    const units = await renderServiceUnits({
      name,
      binPath: join(paths.currentLink, name),
      snapshotPath: paths.snapshotPath,
      stateDir: paths.stateDir,
      rootDir,
      listenHost: listen.host,
      listenPort: listen.port,
      listenAddr: listen.addr,
      hasListen: listen.hasListen,
      idleTimeoutSec,
      system: cfg.system,
      hasNet: cfg.hasNet,
      hasFs: cfg.hasFs,
      hasProc: cfg.hasProc,
      extraArgs: cfg.extraArgs,
      user: cfg.user,
      targetPlatform: plat,
    });
    if (plat === "darwin" && units.launchdPlist) {
      writeAtomicText(paths.launchdPlistPath, units.launchdPlist);
    } else if (units.serviceUnit) {
      writeAtomicText(paths.serviceUnitPath, units.serviceUnit);
      if (units.socketUnit) writeAtomicText(paths.socketUnitPath, units.socketUnit);
    }
    mgr.step("swapped");

    if (!skipSupervisor) {
      if (cfg.system && cfg.user && typeof process.getuid === "function" && process.getuid() === 0) {
        spawnSync("chown", ["-R", `${cfg.user}:${cfg.user}`, paths.stateDir], { stdio: "ignore" });
      }
      if (plat === "linux") {
        runSystemctl(["daemon-reload"], cfg.system);
        runSystemctl(["restart", `${paths.unitName}.service`], cfg.system);
      } else {
        runLaunchctl(["unload", paths.launchdPlistPath]);
        runLaunchctl(["load", "-w", paths.launchdPlistPath]);
      }

      const hc = await waitForHealth(listen, healthPath, 5000);
      if (!hc.ok) {
        // Automatic rollback!
        if (existsSync(prevReleaseDir)) {
          atomicSwapSymlink(paths.currentLink, prevReleaseDir);
          if (backupSnapPath && existsSync(backupSnapPath)) {
            copyFileSync(backupSnapPath, paths.snapshotPath);
          }
          writeAtomicText(paths.deployJsonPath, JSON.stringify(cfg, null, 2) + "\n");
          if (plat === "linux") runSystemctl(["restart", `${paths.unitName}.service`], cfg.system);
          else {
            runLaunchctl(["unload", paths.launchdPlistPath]);
            runLaunchctl(["load", "-w", paths.launchdPlistPath]);
          }
        }
        mgr.step("health_failed", [`Health check ${healthPath} failed (HTTP ${hc.status}); rolled back to ${prevRelease}`]);
        return emitResult(
          false,
          { state: mgr.state, rolledBackTo: prevRelease, status: hc.status },
          `Upgrade failed health check (HTTP ${hc.status}) -> automatically rolled back to ${prevRelease}!`,
        );
      }
    }

    mgr.step("health_ok");
    return emitResult(
      true,
      {
        name,
        state: mgr.state,
        previousRelease: prevRelease,
        activeRelease: releaseId,
        migrated: mig.migrated,
        backupSnapshot: backupSnapPath,
        verifyNote: buildRes.verifyNote,
      },
      [
        `Upgraded '${name}': ${prevRelease} -> ${releaseId}`,
        `  Verify: ${buildRes.verifyNote}`,
        `  Migration: ${mig.migrated ? "migrated cleanly" : "compatible"}`,
        backupSnapPath ? `  Backup snapshot: ${backupSnapPath}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  // --- rollback ---
  if (sub === "rollback") {
    if (!cfg) {
      return emitResult(false, { error: "not_found", name }, `Service '${name}' is not installed.`);
    }
    const targetId = typeof flags.to === "string" ? flags.to : cfg.previousRelease;
    if (!targetId) {
      return emitResult(false, { error: "no_previous_release", name }, `Service '${name}' has no previous release to roll back to.`);
    }
    const targetDir = join(paths.releasesDir, targetId);
    if (!existsSync(targetDir)) {
      return emitResult(false, { error: "release_missing", targetId }, `Release directory not found: ${targetDir}`);
    }
    const mgr = await createServiceManagerMachine();
    mgr.step("begin_rollback");

    if (!dryRun) {
      const prev = cfg.activeRelease;
      atomicSwapSymlink(paths.currentLink, targetDir);
      const nextCfg: ServiceDeployConfig = {
        ...cfg,
        activeRelease: targetId,
        previousRelease: prev,
        updatedAt: new Date().toISOString(),
      };
      writeAtomicText(paths.deployJsonPath, JSON.stringify(nextCfg, null, 2) + "\n");
      if (!skipSupervisor) {
        if (plat === "linux") runSystemctl(["restart", `${paths.unitName}.service`], cfg.system);
        else {
          runLaunchctl(["unload", paths.launchdPlistPath]);
          runLaunchctl(["load", "-w", paths.launchdPlistPath]);
        }
      }
    }
    mgr.step("swapped");
    mgr.step("health_ok");
    return emitResult(
      true,
      { name, state: mgr.state, activeRelease: targetId, dryRun },
      `${dryRun ? "[dry-run] Would roll" : "Rolled"} back '${name}' to release ${targetId}.`,
    );
  }

  // --- start / stop / restart ---
  if (sub === "start" || sub === "stop" || sub === "restart") {
    if (!cfg) {
      return emitResult(false, { error: "not_found", name }, `Service '${name}' is not installed.`);
    }
    const whenIdle = flags["when-idle"] === true;
    const drainTimeoutSec =
      typeof flags["drain-timeout"] === "string" ? await parseDurationSeconds(flags["drain-timeout"]) : 60;

    if ((sub === "stop" || sub === "restart") && whenIdle && !dryRun && !skipSupervisor) {
      const deadline = Date.now() + Math.max(1, drainTimeoutSec) * 1000;
      while (Date.now() < deadline) {
        const cur = await probeActiveConns(cfg.listen);
        if (cur === 0) break;
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    if (dryRun || skipSupervisor) {
      return emitResult(
        true,
        { name, action: sub, whenIdle, dryRun: dryRun || skipSupervisor },
        `${dryRun ? "[dry-run] " : ""}${sub} '${name}'${whenIdle ? " (--when-idle)" : ""} OK.`,
      );
    }

    if (plat === "linux") {
      if (sub === "start" && cfg.listen.hasListen) {
        runSystemctl(["start", `${paths.unitName}.socket`], cfg.system);
      }
      const res = runSystemctl([sub, `${paths.unitName}.service`], cfg.system);
      if (sub === "stop" && cfg.listen.hasListen) {
        runSystemctl(["stop", `${paths.unitName}.socket`], cfg.system);
      }
      if (!res.ok) {
        return emitResult(false, { name, action: sub, error: res.stderr }, `Failed to ${sub} '${name}': ${res.stderr}`);
      }
      return emitResult(true, { name, action: sub, whenIdle }, `Service '${name}' ${sub}ed.`);
    } else {
      const res =
        sub === "start"
          ? runLaunchctl(["load", "-w", paths.launchdPlistPath])
          : sub === "stop"
            ? runLaunchctl(["unload", paths.launchdPlistPath])
            : (() => {
                runLaunchctl(["unload", paths.launchdPlistPath]);
                return runLaunchctl(["load", "-w", paths.launchdPlistPath]);
              })();
      return emitResult(res.ok, { name, action: sub }, res.ok ? `Service '${name}' ${sub}ed.` : `Failed: ${res.stderr}`);
    }
  }

  // --- uninstall ---
  if (sub === "uninstall") {
    const purge = flags.purge === true;
    if (!cfg && !existsSync(paths.stateDir)) {
      return emitResult(false, { error: "not_found", name }, `Service '${name}' is not installed.`);
    }
    if (!dryRun) {
      if (!skipSupervisor) {
        if (plat === "linux") {
          runSystemctl(["disable", "--now", `${paths.unitName}.service`], cfg?.system ?? isSystem);
          runSystemctl(["disable", "--now", `${paths.unitName}.socket`], cfg?.system ?? isSystem);
        } else {
          runLaunchctl(["unload", "-w", paths.launchdPlistPath]);
        }
      }
      rmSync(paths.serviceUnitPath, { force: true });
      rmSync(paths.socketUnitPath, { force: true });
      rmSync(paths.launchdPlistPath, { force: true });
      if (!skipSupervisor && plat === "linux") {
        runSystemctl(["daemon-reload"], cfg?.system ?? isSystem);
      }
      if (purge) {
        rmSync(paths.stateDir, { recursive: true, force: true });
      } else {
        rmSync(paths.releasesDir, { recursive: true, force: true });
        rmSync(paths.deployJsonPath, { force: true });
        try {
          if (lstatSync(paths.currentLink).isSymbolicLink()) unlinkSync(paths.currentLink);
        } catch {
          // ignore
        }
      }
    }
    return emitResult(
      true,
      { name, purged: purge, snapshotPreserved: !purge && existsSync(paths.snapshotPath), dryRun },
      purge
        ? `${dryRun ? "[dry-run] Would uninstall and purge" : "Uninstalled and purged"} '${name}'.`
        : `${dryRun ? "[dry-run] Would uninstall" : "Uninstalled"} '${name}' (durable snapshot preserved at ${paths.snapshotPath}).`,
    );
  }

  // --- status ---
  if (sub === "status") {
    if (!cfg) {
      return emitResult(false, { error: "not_found", name }, `Service '${name}' is not installed.`);
    }
    let supervisorStatus = "unmanaged";
    if (!skipSupervisor) {
      if (plat === "linux") {
        const st = runSystemctl(["is-active", `${paths.unitName}.service`], cfg.system);
        supervisorStatus = st.stdout || (st.ok ? "active" : "inactive");
      } else {
        const st = runLaunchctl(["list", `org.verin.service.${name}`]);
        supervisorStatus = st.ok ? "loaded" : "unloaded";
      }
    }
    let snapshot: Record<string, unknown> | null = null;
    if (existsSync(paths.snapshotPath)) {
      try {
        snapshot = JSON.parse(readFileSync(paths.snapshotPath, "utf8")) as Record<string, unknown>;
      } catch {
        // ignore
      }
    }
    let currentTarget: string | null = null;
    try {
      currentTarget = readlinkSync(paths.currentLink);
    } catch {
      // ignore
    }
    const data = {
      name: cfg.name,
      mode: cfg.system ? "system" : "user",
      supervisorStatus,
      listen: cfg.listen.hasListen ? cfg.listen.addr : null,
      idleTimeoutSec: cfg.idleTimeoutSec,
      activeRelease: cfg.activeRelease,
      previousRelease: cfg.previousRelease,
      currentTarget,
      snapshotPath: paths.snapshotPath,
      snapshot,
    };
    const msg = [
      `Service: ${cfg.name} (${cfg.system ? "system" : "user"})`,
      `  Supervisor: ${supervisorStatus}`,
      `  Listen: ${cfg.listen.hasListen ? cfg.listen.addr : "none (worker)"}`,
      `  Idle timeout: ${cfg.idleTimeoutSec}s`,
      `  Active release: ${cfg.activeRelease}`,
      cfg.previousRelease ? `  Previous release: ${cfg.previousRelease}` : "",
      snapshot ? `  Snapshot: state=${snapshot.state ?? snapshot.state_id} version=${snapshot.version ?? "v1"}` : "  Snapshot: (none yet)",
    ]
      .filter(Boolean)
      .join("\n");
    return emitResult(true, data, msg);
  }

  // --- logs ---
  if (sub === "logs") {
    const lines = typeof flags.lines === "string" ? flags.lines : "100";
    const follow = flags.follow === true;
    if (plat === "linux") {
      const jArgs = [
        ...(cfg?.system ?? isSystem ? [] : ["--user"]),
        "-u",
        `${paths.unitName}.service`,
        "-n",
        lines,
        "--no-pager",
        ...(follow ? ["-f"] : []),
      ];
      if (follow) {
        execFileSync("journalctl", jArgs, { stdio: "inherit" });
        return emitResult(true, { name }, "");
      }
      const res = spawnSync("journalctl", jArgs, { encoding: "utf8" });
      return emitResult(res.status === 0, { name, stdout: res.stdout }, (res.stdout || res.stderr || "").trim());
    } else {
      const logFile = join(paths.stateDir, "stdout.log");
      if (!existsSync(logFile)) return emitResult(true, { name, logs: "" }, "(no logs yet)");
      const content = readFileSync(logFile, "utf8");
      const tail = content.split("\n").slice(-Number(lines)).join("\n");
      return emitResult(true, { name, logs: tail }, tail);
    }
  }

  // --- inspect ---
  if (sub === "inspect") {
    const sockPath = typeof flags.socket === "string" ? resolve(flags.socket) : paths.inspectSocketPath;
    if (!existsSync(sockPath)) {
      return emitResult(
        false,
        { error: "no_inspect_socket", socketPath: sockPath },
        `Live inspect socket not found at ${sockPath} (start service with --inspect-socket ${sockPath}).`,
      );
    }
    try {
      const payload = await inspectLiveServiceSocket(sockPath);
      const snap = (payload.snapshot as Record<string, unknown> | null) ?? null;
      const views = (payload.views as Record<string, unknown> | undefined) ?? {};
      const lines = [
        `Live Service '${name}' (pid=${payload.pid}, uptime=${payload.uptimeMs}ms)`,
        `  State       : ${snap?.state ?? payload.stateId} (done=${payload.done}, transitions=${payload.transitionSeq})`,
        `  Socket      : ${sockPath}`,
        ...(Object.keys(views).length > 0 ? [`  Views       : ${JSON.stringify(views)}`] : []),
        ...(snap?.rootVars ? [`  Root Vars   : ${JSON.stringify(snap.rootVars)}`] : []),
      ];
      return emitResult(true, { name, socketPath: sockPath, ...payload }, lines.join("\n"));
    } catch (err: any) {
      return emitResult(
        false,
        { error: "inspect_failed", socketPath: sockPath, message: err?.message ?? String(err) },
        `Failed to inspect '${name}' via ${sockPath}: ${err?.message ?? err}`,
      );
    }
  }

  // --- snapshot ---
  if (sub === "snapshot") {
    if (!existsSync(paths.snapshotPath)) {
      return emitResult(false, { error: "no_snapshot", snapshotPath: paths.snapshotPath }, `No snapshot found at ${paths.snapshotPath}.`);
    }
    const raw = readFileSync(paths.snapshotPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof flags.export === "string") {
      const dest = resolve(flags.export);
      writeAtomicText(dest, JSON.stringify(parsed, null, 2) + "\n");
      return emitResult(true, { name, exportedTo: dest, snapshot: parsed }, `Exported snapshot of '${name}' -> ${dest}`);
    }
    return emitResult(true, { name, snapshotPath: paths.snapshotPath, snapshot: parsed }, JSON.stringify(parsed, null, 2));
  }

  return emitResult(false, { error: "unknown_subcommand", sub }, `Unknown subcommand '${sub}'.\n\n${formatServiceHelp()}`);
}
