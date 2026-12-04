import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compile, initMachine, parse, check } from "../src/index.ts";
import { emitWasmRt } from "../src/wasm-rt-emit.ts";
import { createWasmRtMachine } from "../src/wasm-rt.ts";

const CLI_BIN = resolve(import.meta.dirname, "../dist/cli.js");

test("1. Layer 1: os.args() + list pattern match works in Safe WASM and via `verin run -- <args>`", () => {
  const src = `use os, pty

res = match os.args() {
  ["init", dir]          => { cmd: "init", dir: dir }
  ["build", "--release"] => { cmd: "build", release: true }
  ["build", ...files]    => { cmd: "build", files: files }
  ["-h"], ["--help"], [] => { cmd: "help" }
  _                      => { cmd: "unknown", raw: os.args() }
}
pty.writeln(json.encode(res))
return res
`;
  const { wasm } = compile(src);
  assert.deepEqual(initMachine(wasm, {}, { args: ["init", "my-app"] }).output, { cmd: "init", dir: "my-app" });
  assert.deepEqual(initMachine(wasm, {}, { args: ["build", "--release"] }).output, { cmd: "build", release: true });
  assert.deepEqual(initMachine(wasm, {}, { args: ["build", "a.verin", "b.verin"] }).output, { cmd: "build", files: ["a.verin", "b.verin"] });
  assert.deepEqual(initMachine(wasm, {}, { args: ["--help"] }).output, { cmd: "help" });
  assert.deepEqual(initMachine(wasm, {}, { args: [] }).output, { cmd: "help" });

  // End-to-end `verin run file.verin -- ...` passthrough (even when user args contain `--mode` or `--fuel`)
  const tmp = mkdtempSync(join(tmpdir(), "verin-cli-run-"));
  try {
    const f = join(tmp, "tool.verin");
    writeFileSync(f, src, "utf8");
    const out = execFileSync(process.execPath, [CLI_BIN, "run", f, "--", "build", "src/a.verin", "src/b.verin"], {
      encoding: "utf8",
    });
    const firstLine = out.trim().split("\n")[0]!;
    assert.deepEqual(JSON.parse(firstLine), { cmd: "build", files: ["src/a.verin", "src/b.verin"] });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. Layer 2: packages/std/cli.verin cli.parse() covers flags, types, subcommands, positionals, --, --help, and typo hints across Safe WASM & Fast i64 WASM", () => {
  const src = `
fn runCases(): record {
  spec = {
    name: "audit",
    about: "Scan files by size",
    subcommands: [
      { name: "scan", help: "Scan workspace" },
      { name: "stats", help: "Show stats" }
    ],
    flags: [
      { name: "pattern", short: "p", type: "str",  default: "src/**/*.ts", help: "Glob pattern" },
      { name: "min",     short: "m", type: "int",  default: 100,           help: "Minimum lines" },
      { name: "ratio",   short: "r", type: "f64",  default: 0.5,           help: "Threshold" },
      { name: "verbose", short: "v", type: "bool", default: false,         help: "Verbose output" },
      { name: "quiet",   short: "q", type: "bool", default: false,         help: "Quiet output" },
      { name: "tag",     short: "t", type: "list",                         help: "Repeatable tag" }
    ],
    positionals: [
      { name: "dir", default: ".", help: "Root directory" }
    ]
  }

  c1 = cli.parse(["scan", "-vq", "-p", "lib/**/*.verin", "--min=42", "--ratio", "1.25", "-t", "a", "-t=b", "packages", "--", "--extra", "-z"], spec)
  c2 = cli.parse(["--no-verbose", "-m50", "-5"], spec)
  c3 = cli.parse(["--help"], spec)
  c4 = cli.parse(["-vh"], spec)
  c5 = cli.parse(["--pattrn", "foo"], spec)
  c6 = cli.parse(["--min", "notanint"], spec)
  c7 = cli.parse(["-p"], spec)

  reqSpec = {
    name: "deploy",
    flags: [
      { name: "token", type: "str", required: true, help: "Auth token" }
    ],
    positionals: [
      { name: "env", required: true, help: "Target env" }
    ]
  }
  c8 = cli.parse([], reqSpec)
  c9 = cli.parse(["--token", "abc"], reqSpec)
  c10 = cli.parse(["--token", "abc", "prod"], reqSpec)

  return {
    c1Ok: c1.ok,
    c1Sub: c1.sub,
    c1Pat: c1.flags.pattern,
    c1Min: c1.flags.min,
    c1Ratio: c1.flags.ratio,
    c1Verbose: c1.flags.verbose,
    c1Quiet: c1.flags.quiet,
    c1Tags: c1.flags.tag,
    c1Pos: c1.pos,
    c1Dir: c1.named.dir,
    c1Rest: c1.rest,
    c2Ok: c2.ok,
    c2Verbose: c2.flags.verbose,
    c2Min: c2.flags.min,
    c2Pos: c2.pos,
    c3Help: c3.help,
    c3HasUsage: c3.helpText.has("Usage: audit <command> [options] [dir]"),
    c3HasOpt: c3.helpText.has("-p, --pattern <str>"),
    c4Help: c4.help,
    c5Ok: c5.ok,
    c5Err: c5.error,
    c6Ok: c6.ok,
    c6Err: c6.error,
    c7Ok: c7.ok,
    c7Err: c7.error,
    c8Ok: c8.ok,
    c8Err: c8.error,
    c9Ok: c9.ok,
    c9Err: c9.error,
    c10Ok: c10.ok,
    c10Env: c10.named.env
  }
}

view result: record = runCases()
return runCases()
`;

  const expected = {
    c1Ok: true,
    c1Sub: "scan",
    c1Pat: "lib/**/*.verin",
    c1Min: 42,
    c1Ratio: 1.25,
    c1Verbose: true,
    c1Quiet: true,
    c1Tags: ["a", "b"],
    c1Pos: ["packages"],
    c1Dir: "packages",
    c1Rest: ["--extra", "-z"],
    c2Ok: true,
    c2Verbose: false,
    c2Min: 50,
    c2Pos: ["-5"],
    c3Help: true,
    c3HasUsage: true,
    c3HasOpt: true,
    c4Help: true,
    c5Ok: false,
    c5Err: "Unknown flag '--pattrn'. Did you mean '--pattern'?",
    c6Ok: false,
    c6Err: "Invalid integer for --min: 'notanint'",
    c7Ok: false,
    c7Err: "Flag '-p' requires a value",
    c8Ok: false,
    c8Err: "Missing required flag '--token'",
    c9Ok: false,
    c9Err: "Missing required argument '<env>'",
    c10Ok: true,
    c10Env: "prod",
  };

  // Safe WASM
  const { wasm } = compile(src);
  assert.deepEqual(initMachine(wasm).output, expected);

  // Fast i64 WASM (wasm-rt)
  const checked = check(parse(src));
  const { wasm: rtWasm, meta } = emitWasmRt(checked);
  const rtMachine = createWasmRtMachine(rtWasm, meta);
  assert.deepEqual(rtMachine.view("result"), expected);
});

test("3. Layer 1 + Layer 2 LLVM Native standalone binary parity (`os.args()` + `cli.parse()`)", () => {
  const src = `use os, pty

spec = {
  name: "native-tool",
  about: "Native CLI parity test",
  subcommands: ["run", "check"],
  flags: [
    { name: "port", short: "p", type: "int", default: 8080, help: "Listen port" },
    { name: "verbose", short: "v", type: "bool", default: false, help: "Verbose logs" }
  ],
  positionals: [
    { name: "target", default: "index.verin", help: "Target file" }
  ]
}

cmd = cli.parse(os.args(), spec)
pty.writeln(json.encode({ ok: cmd.ok, help: cmd.help, sub: cmd.sub, flags: cmd.flags, named: cmd.named, rest: cmd.rest, error: cmd.error }))
return cmd.ok
`;
  const tmp = mkdtempSync(join(tmpdir(), "verin-cli-native-"));
  try {
    const srcPath = join(tmp, "native-tool.verin");
    const binPath = join(tmp, "native-tool");
    writeFileSync(srcPath, src, "utf8");
    execFileSync(process.execPath, [
      CLI_BIN,
      "compile",
      srcPath,
      "--target",
      "native",
      "--app",
      "--allow-cap",
      "os,pty",
      "--lto",
      "off",
      "-o",
      binPath,
    ]);
    const out1 = execFileSync(binPath, ["run", "-v", "--port=9090", "app.verin", "--", "extra"], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(out1.trim()), {
      ok: true,
      help: false,
      sub: "run",
      flags: { port: 9090, verbose: true },
      named: { target: "app.verin" },
      rest: ["extra"],
      error: "",
    });
    const out2 = execFileSync(binPath, ["--prot", "9090"], { encoding: "utf8" });
    const parsed2 = JSON.parse(out2.trim());
    assert.equal(parsed2.ok, false);
    assert.equal(parsed2.error, "Unknown flag '--prot'. Did you mean '--port'?");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
