import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compile,
  CompileError,
  initMachine,
  stepMachine,
  readManifest,
  verifyJournal,
  runSource,
} from "../src/index.ts";

test("1. examples/01-hello.verin compiles to tiny .wasm and runs pty.write with default and custom inputs", () => {
  const src = readFileSync(new URL("../examples/01-hello.verin", import.meta.url), "utf8");
  const { wasm, checked } = compile(src);

  assert.ok(wasm.byteLength < 4096, `Expected tiny .wasm, got ${wasm.byteLength} bytes`);
  assert.deepEqual(wasm.slice(0, 4), new Uint8Array([0x00, 0x61, 0x73, 0x6d]));
  assert.deepEqual(checked.manifest.capabilities, ["pty"]);

  // Default input
  const r1 = initMachine(wasm);
  assert.equal(r1.done, true);
  assert.equal(r1.ptyOutput, "Hello, world!\n");
  assert.equal(r1.output, "Hello, world!");

  // Custom input
  const r2 = initMachine(wasm, { name: "visionik" });
  assert.equal(r2.done, true);
  assert.equal(r2.ptyOutput, "Hello, visionik!\n");
  assert.equal(r2.output, "Hello, visionik!");
});

test("2. <<<tag ... tag>>> raw inline, dedented multi-line, and <<<$tag interpolated blocks", () => {
  const tmp = mkdtempSync(join(tmpdir(), "statescript-"));
  try {
    const src = `
      use fs

      pat = <<<re ^foo\\d+"bar"$ re>>>

      code = <<<ts
        export function greet(name: string) {
          return \`Hello, \${name}!\\n\`
        }
      ts>>>

      label = "prod"
      note = <<<$txt
        env = \${label}
        raw_quotes = "ok"
      txt>>>

      fs.write("app.ts", code)
      fs.edit("app.ts",
        <<<old
          return \`Hello, \${name}!\\n\`
        old>>>,
        <<<new
          return \`Hi, \${name}!\\n\`
        new>>>
      )
      saved = fs.read("app.ts")
      return { pat, note, saved: saved.text }
    `;

    const res = runSource(src, {}, { cwd: tmp });
    assert.equal(res.done, true);
    const out = res.output as { pat: string; note: string; saved: string };
    assert.equal(out.pat, '^foo\\d+"bar"$');
    assert.equal(out.note, 'env = prod\nraw_quotes = "ok"');
    assert.equal(
      out.saved,
      'export function greet(name: string) {\n  return `Hi, ${name}!\\n`\n}',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("3. unified | pipelines with .field subject, WASM where/map/sort/tally loops, and $`...` shell", () => {
  const src = `
    use sh

    items = [
      { path: "a.ts", lines: 50,  kind: "code" },
      { path: "b.ts", lines: 320, kind: "code" },
      { path: "c.md", lines: 400, kind: "doc"  },
      { path: "d.ts", lines: 210, kind: "code" }
    ]

    big = items
      |> where(.lines > 100 && .kind == "code")
      |> sort(-.lines)
      |> map({ file: .path, n: .lines })
      |> take(2)

    counts = items |> tally(.kind)

    // Shell command piped straight into structured data verbs!
    shell_hits = $\`printf "alpha\\nbeta-xyz\\ngamma\\ndelta-xyz\\n"\`
      |> lines
      |> grep("xyz")
      |> take(5)

    return { big, counts, shell_hits }
  `;

  const res = runSource(src);
  assert.equal(res.done, true);
  assert.deepEqual(res.output, {
    big: [
      { file: "b.ts", n: 320 },
      { file: "d.ts", n: 210 },
    ],
    counts: [
      { key: "code", n: 3 },
      { key: "doc", n: 1 },
    ],
    shell_hits: ["beta-xyz", "delta-xyz"],
  });
});

test("4. full durable statechart pause/resume across WASM instances, timer wakeup, exit hook, actionable refusal, and hash-chained journal", () => {
  const src = readFileSync(new URL("../examples/06-durable-approval.verin", import.meta.url), "utf8");
  const { wasm, mermaid } = compile(src);

  assert.ok(mermaid.includes("stateDiagram-v2"));
  assert.ok(mermaid.includes("review --> deploying: on approve"));

  // Step 1: init -> testing (attempt 1) -> settles in backoff waiting on 30s timer!
  const s1 = initMachine(wasm, { repo: "acme/api", sha: "deadbeef" });
  assert.equal(s1.done, false);
  assert.equal(s1.snapshot.state, "backoff");
  assert.equal(s1.snapshot.rootVars.attempts, 1);
  assert.equal(s1.snapshot.stateArgs.last_err, "flaky network on attempt 1");
  assert.equal(s1.snapshot.waiting?.timers.length, 1);
  assert.equal(s1.snapshot.waiting?.timers[0].durationMs, 30_000);

  // Serialize snapshot to JSON string (simulating SQLite / Durable Object persistence & WASM teardown!)
  const persisted1 = JSON.stringify(s1.snapshot);

  // Step 2: wake brand-new WASM instance when 30s timer fires -> testing (attempt 2) -> settles in review(42)!
  const timerId = s1.snapshot.waiting!.timers[0].id;
  const s2 = stepMachine(wasm, JSON.parse(persisted1), { name: timerId });
  assert.equal(s2.ok, true);
  assert.equal(s2.done, false);
  assert.equal(s2.snapshot.state, "review");
  assert.equal(s2.snapshot.rootVars.attempts, 2);
  assert.equal(s2.snapshot.stateArgs.passed, 42);
  assert.deepEqual(s2.snapshot.waiting?.events, ["approve", "reject"]);

  // Step 3: send an ILLEGAL event in `review` -> Duran-style actionable refusal + recorded in journal!
  const sBad = stepMachine(wasm, s2.snapshot, { name: "merge_without_review" });
  assert.equal(sBad.ok, false);
  assert.equal(sBad.refused?.state, "review");
  assert.ok(sBad.refused?.allowedEvents.includes("approve"));
  assert.ok(sBad.refused?.allowedEvents.includes("reject"));
  assert.equal(sBad.snapshot.state, "review");

  // Step 4: resume from JSON with `approve("alice")` -> runs exit block -> deploying -> final done!
  const persisted2 = JSON.stringify(sBad.snapshot);
  const s3 = stepMachine(wasm, JSON.parse(persisted2), { name: "approve", args: ["alice"] });
  assert.equal(s3.ok, true);
  assert.equal(s3.done, true);
  assert.equal(s3.snapshot.state, "done");
  assert.ok(s3.ptyOutput.includes("[review] leaving review (reviewer=alice)"));
  assert.ok(s3.ptyOutput.includes("[deploying] shipping deadbeef approved by alice"));
  assert.deepEqual(s3.output, {
    repo: "acme/api",
    sha: "deadbeef",
    approved_by: "alice",
    attempts: 2,
  });
  // State-scoped var `reviewer` was dropped on exit!
  assert.deepEqual(s3.snapshot.stateVars, {});

  // Step 5: Verify tamper-evident SHA-256 hash-chained journal!
  assert.deepEqual(verifyJournal(s3.snapshot.journal), { ok: true });
  const tampered = JSON.parse(JSON.stringify(s3.snapshot.journal));
  tampered[1].toState = "deploying";
  assert.equal(verifyJournal(tampered).ok, false);
});

test("5. capability manifest embedded in .wasm custom section + host capability enforcement + fuel budget", () => {
  const src = `
    use pty
    pty.write("hi")
    return 1
  `;
  const { wasm } = compile(src);
  const manifest = readManifest(wasm);
  assert.deepEqual(manifest.capabilities, ["pty"]);
  assert.equal(manifest.writes, true);

  // Host denying `pty` fails BEFORE instantiating!
  assert.throws(() => initMachine(wasm, {}, { allow: ["fs"] }), /Capability policy denied/);

  // Fuel budget enforcement in WASM loop!
  const loopSrc = `
    xs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    return xs |> map(. + 1)
  `;
  const loopWasm = compile(loopSrc).wasm;
  assert.throws(() => initMachine(loopWasm, {}, { fuelLimit: 5 }), /Fuel budget exceeded/);
});

test("6. static checker catches undeclared capabilities, unknown states, wrong arity, and trap states", () => {
  // Missing `use pty`
  assert.throws(() => compile(`pty.write("oops")`), (err: unknown) => {
    assert.ok(err instanceof CompileError);
    assert.match(err.message, /Capability 'pty' is used without 'use pty'/);
    return true;
  });

  // Unknown transition target + wrong arity
  assert.throws(
    () =>
      compile(`
        state start { -> ghost }
        final state done(x: int)
      `),
    /Unknown transition target state 'ghost'/,
  );

  assert.throws(
    () =>
      compile(`
        state start { -> done }
        final state done(x: int)
      `),
    /expects 1 argument\(s\), got 0/,
  );

  // Trap state (non-final with no outgoing transition, on, timer, or return)
  assert.throws(
    () =>
      compile(`
        state stuck { x = 1 + 2 }
      `),
    /Trap state 'stuck'/,
  );
});

test("7. out-of-band `texts` host handles pass large files with zero escaping", () => {
  const tmp = mkdtempSync(join(tmpdir(), "statescript-texts-"));
  try {
    const bigFile = '#!/usr/bin/env bash\necho "hello `world` \'quotes\' ${USER}"\n';
    const res = runSource(
      `
        use fs
        fs.write("script.sh", big_script)
        return fs.read("script.sh").lines
      `,
      {},
      { cwd: tmp, texts: { big_script: bigFile } },
    );
    assert.equal(res.done, true);
    assert.equal(res.output, 3);
    assert.equal(readFileSync(join(tmp, "script.sh"), "utf8"), bigFile);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
