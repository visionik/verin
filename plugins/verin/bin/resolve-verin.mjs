import { existsSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";

/**
 * Resolve how to invoke the Verin CLI from plugin launchers across POSIX and Windows:
 * 1. Local repo `dist/cli.js` (when running from a source checkout)
 * 2. Global `verin` (`verin.cmd` / `verin.exe` on Windows) found on `PATH`
 * 3. `npx` (`npx.cmd` with `shell: true` on Windows) fallback
 */
export function resolveVerinLauncher(
  binDir,
  opts = {},
) {
  const platform = opts.platform ?? process.platform;
  const envPath = opts.envPath ?? process.env.PATH ?? "";
  const execPath = opts.execPath ?? process.execPath;
  const exists = opts.exists ?? existsSync;
  const isWin = platform === "win32";

  // 1. Source checkout `dist/cli.js`
  const repoCli = resolve(binDir, "..", "..", "..", "dist", "cli.js");
  if (exists(repoCli)) {
    return { cmd: execPath, prefixArgs: [repoCli], shell: false, source: "repo" };
  }

  // 2. Global `verin` on PATH
  const candidates = isWin ? ["verin.cmd", "verin.exe", "verin"] : ["verin"];
  const sep = opts.pathDelimiter ?? (isWin ? ";" : delimiter);
  for (const rawDir of envPath.split(sep)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    for (const name of candidates) {
      const full = join(dir, name);
      if (exists(full)) {
        return {
          cmd: full,
          prefixArgs: [],
          shell: isWin && (name.endsWith(".cmd") || name.endsWith(".bat")),
          source: "global",
        };
      }
    }
  }

  // 3. `npx` fallback (Windows requires `npx.cmd` / `shell: true`)
  return {
    cmd: isWin ? "npx.cmd" : "npx",
    prefixArgs: ["-y", "verin-lang"],
    shell: isWin,
    source: "npx",
  };
}
