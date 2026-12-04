import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSource, StreamHandle } from "../src/index.ts";
import { createFileReadStream, streamLines } from "../src/stream.ts";

test("1. pull-based fs.read.stream stops early on take(3) and closes OS fd immediately", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ss-stream-pull-"));
  try {
    const file = join(tmp, "big.log");
    // Write 4,000 lines (~120 KB)
    const lines = Array.from({ length: 4000 }, (_, i) => `line-${i}: payload-data-padding-xxxx`);
    writeFileSync(file, lines.join("\n") + "\n", "utf8");

    // Verify at stream primitive level that reading 3 lines with 1 KB chunks reads ONLY 1 chunk & closes fd!
    const rawStream = createFileReadStream(file, 1024);
    const top3 = streamLines(rawStream).take(3);
    assert.deepEqual(top3, lines.slice(0, 3));
    assert.equal(rawStream.stats.chunksRead, 1);
    assert.equal(rawStream.stats.bytesRead, 1024);
    assert.equal(rawStream.stats.closed, true);

    // Same through compiled WASM!
    const res = runSource(
      `
        use fs, stream
        return fs.read.stream("big.log", { chunkSize: 1024 })
          |> stream.lines()
          |> take(3)
      `,
      {},
      { cwd: tmp },
    );
    assert.equal(res.done, true);
    assert.deepEqual(res.output, lines.slice(0, 3));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. zero-copy fs.read.stream | crypto.sha256.tap | stream.gzip | fs.write.stream round-trip", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ss-stream-gz-"));
  try {
    const content = Array.from({ length: 200 }, (_, i) => `row=${i} hello-statescript-streams`).join("\n") + "\n";
    writeFileSync(join(tmp, "backup.txt"), content, "utf8");
    const expectedSha = createHash("sha256").update(content).digest("hex");

    const res = runSource(
      `
        use fs, stream, crypto

        hasher = crypto.sha256.tap()
        written = fs.read.stream("backup.txt")
          |> hasher
          |> stream.gzip()
          |> fs.write.stream("backup.txt.gz")

        restored = fs.read.stream("backup.txt.gz")
          |> stream.gunzip()
          |> stream.lines()
          |> take(3)

        return {
          sha: hasher.digest(),
          gzBytes: written.bytes,
          first3: restored
        }
      `,
      {},
      { cwd: tmp },
    );

    assert.equal(res.done, true);
    const out = res.output as { sha: string; gzBytes: number; first3: string[] };
    assert.equal(out.sha, expectedSha);
    assert.ok(out.gzBytes > 0 && out.gzBytes < content.length, `Expected gzip compression: ${out.gzBytes} < ${content.length}`);
    assert.deepEqual(out.first3, [
      "row=0 hello-statescript-streams",
      "row=1 hello-statescript-streams",
      "row=2 hello-statescript-streams",
    ]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("3. Tokio-style Framed binary streaming survives brutal 3-byte chunk fragmentation", () => {
  const res = runSource(`
    use stream

    frame Packet {
      version: u4,
      kind: u4,
      seq: u16be,
      len: u16be,
      body: bytes[len],
    }

    packets = [
      { version: 1, kind: 4, seq: 1, len: 5, body: "alpha" },
      { version: 1, kind: 2, seq: 2, len: 4, body: "skip"  },
      { version: 1, kind: 4, seq: 3, len: 4, body: "beta"  },
      { version: 1, kind: 4, seq: 4, len: 5, body: "gamma" }
    ]

    // Encode -> fragment into tiny 3-byte chunks -> stream.decode -> filter -> batch(2)
    decoded = stream.from(packets)
      |> stream.encode(Packet)
      |> stream.chunks(3)
      |> stream.decode(Packet)
      |> where(.kind == 4)
      |> map(.body)
      |> stream.batch(2)
      |> stream.collect()

    return decoded
  `);

  assert.equal(res.done, true);
  assert.deepEqual(res.output, [["alpha", "beta"], ["gamma"]]);
});

test("4. streaming grammar parsing + fs.read.batch dot-modifier hierarchy", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ss-stream-batch-"));
  try {
    writeFileSync(join(tmp, "a.log"), "2026-11-26 [INFO] boot\n2026-11-26 [ERROR] fail1\n", "utf8");
    writeFileSync(join(tmp, "b.log"), "2026-11-26 [ERROR] fail2\n", "utf8");

    const res = runSource(
      `
        use fs, stream

        grammar LogLine : ebnf <<<ebnf
          line  = ts " [" level "] " msg
          ts    = [0-9]+ "-" [0-9]+ "-" [0-9]+
          level = "INFO" | "WARN" | "ERROR"
          msg   = [^\\n]+
        ebnf>>>

        batch = fs.read.batch(["a.log", "b.log", "missing.log"])
        parsed = fs.read.stream("a.log")
          |> stream.lines()
          |> stream.parse(LogLine)
          |> tally(.level)

        return { okCount: batch.ok.len, failedCount: batch.failed.len, parsed }
      `,
      {},
      { cwd: tmp },
    );

    assert.equal(res.done, true);
    assert.deepEqual(res.output, {
      okCount: 2,
      failedCount: 1,
      parsed: [
        { key: "INFO", n: 1 },
        { key: "ERROR", n: 1 },
      ],
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("5. zero-keyword user-defined `: Source`, `: Transform`, and `: Sink` machines run compiled in WASM pipes", () => {
  // End-to-end Source -> Transform -> Sink pipeline all written as StateScript machines!
  const res = runSource(`
    machine Counter(limit: int) : Source {
      var cur = 0
      state active {
        on pull {
          if cur >= limit { -> done }
          cur += 1
          emit out(cur)
        }
      }
      final state done
    }

    machine Double : Transform {
      state active {
        on item(n: int) { emit out(n * 2) }
        on eof -> done
      }
      final state done
    }

    machine Sum : Sink {
      var total = 0
      state active {
        on item(n: int) { total += n }
        on eof -> done(total)
      }
      final state done(result: int)
    }

    // 1..5 -> doubled (2,4,6,8,10) -> summed = 30!
    return Counter(5) |> Double() |> Sum()
  `);

  assert.equal(res.done, true);
  assert.equal(res.output, 30);

  // Also run examples/10-streaming-io.verin (JoinStackTraces : Transform + pty.write.stream!)
  const exSrc = readFileSync(new URL("../examples/10-streaming-io.verin", import.meta.url), "utf8");
  const exRes = runSource(exSrc);
  assert.equal(exRes.done, true);
  const out = exRes.output as { errors: number; first: string };
  assert.equal(out.errors, 2);
  assert.ok(out.first.includes("TypeError: cannot read x"));
  assert.ok(out.first.includes("at parse (src/parser.ts:12)"));
  assert.ok(exRes.ptyOutput.includes("TypeError: null handle"));
});
