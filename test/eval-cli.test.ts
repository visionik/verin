import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "src/cli.ts");

test("1. verin --version and verin --help exit 0 cleanly", () => {
  const ver = execFileSync(process.execPath, [CLI, "--version"], { encoding: "utf8" });
  assert.match(ver, /verin-lang \d+\.\d+\.\d+/);

  const help = execFileSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  assert.match(help, /verin eval/);
  assert.match(help, /verin doctor/);
});

test("2. verin eval / -e executes one-liners, piped NDJSON stdin, --raw, and --json", () => {
  // Basic arithmetic
  const r1 = execFileSync(process.execPath, [CLI, "-e", "return 21 * 2"], { encoding: "utf8" }).trim();
  assert.equal(r1, "42");

  // Piped stdin auto-binding (`stdin | data.ndjson | tally(.svc)`)
  const ndjson = '{"svc":"api","ms":120}\n{"svc":"auth","ms":40}\n{"svc":"api","ms":310}\n';
  const rPipe = spawnSync(
    process.execPath,
    [CLI, "-e", "return stdin | data.ndjson | tally(.svc)"],
    { input: ndjson, encoding: "utf8" },
  );
  assert.equal(rPipe.status, 0, rPipe.stderr);
  assert.deepEqual(JSON.parse(rPipe.stdout), [
    { key: "api", n: 2 },
    { key: "auth", n: 1 },
  ]);

  // --raw (-r) unquoted string output + --input
  const rRaw = execFileSync(
    process.execPath,
    [CLI, "eval", 'input who: str; return "hi " + who', "--input", "who=verin", "-r"],
    { encoding: "utf8" },
  );
  assert.equal(rRaw.trim(), "hi verin");

  // --json metadata envelope
  const rJson = JSON.parse(
    execFileSync(process.execPath, [CLI, "eval", "return [1, 2, 3] | sum", "--json"], { encoding: "utf8" }),
  );
  assert.equal(rJson.ok, true);
  assert.equal(rJson.output, 6);
  assert.ok(rJson.wasmBytes > 0);
});

test("3. verin eval enforces strict capability & fs:ro sandboxing", () => {
  const ws = mkdtempSync(join(tmpdir(), "verin-eval-cap-"));
  try {
    writeFileSync(join(ws, "hello.txt"), "one\ntwo\nthree\n", "utf8");

    // Read-only fs works under --caps fs:ro
    const rOk = execFileSync(
      process.execPath,
      [CLI, "eval", 'use fs; return fs.read("hello.txt").lines', "--root", ws, "--caps", "fs:ro"],
      { encoding: "utf8" },
    ).trim();
    assert.equal(rOk, "4");

    // fs.write is strictly blocked under --caps fs:ro
    const rWrite = spawnSync(
      process.execPath,
      [CLI, "eval", 'use fs; fs.write("pwn.txt", "nope"); return true', "--root", ws, "--caps", "fs:ro"],
      { encoding: "utf8" },
    );
    assert.notEqual(rWrite.status, 0);
    assert.equal(existsSync(join(ws, "pwn.txt")), false);

    // Undeclared capability (web) is blocked before execution
    const rWeb = spawnSync(
      process.execPath,
      [CLI, "eval", 'use web; return web.get("https://example.com")', "--root", ws, "--caps", "fs:ro"],
      { encoding: "utf8" },
    );
    assert.notEqual(rWeb.status, 0);
    assert.match(rWeb.stderr, /Capability denied.*web/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
