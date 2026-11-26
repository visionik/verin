import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  compile,
  createLiveMachine,
  initMachine,
  parse,
  resolveProgramImports,
  serveTcpFlow,
} from "../src/index.ts";

const ACTOR_EXAMPLE = resolve(import.meta.dirname, "../examples/13-actor-http-server.st");

test("1. native WASM `fn` functions support recursion, local frame isolation, default params, and state calls", () => {
  const src = `
fn fact(n: int) -> int {
  if n <= 1 { return 1 }
  return n * fact(n - 1)
}

fn greet(who: str, prefix: str = "Hello") -> str {
  msg = "\${prefix}, \${who}!"
  msg
}

var result = 0

state compute {
  msg = "outer-preserved"
  f = fact(6)
  g = greet("StateScript")
  g2 = greet("WASM", "Yo")
  result = f
  -> done({ fact: f, g: g, g2: g2, outer: msg })
}

final state done(out)
`;

  const { wasm } = compile(src);
  const res = initMachine(wasm);
  assert.deepEqual(res.output, {
    fact: 720,
    g: "Hello, StateScript!",
    g2: "Yo, WASM!",
    outer: "outer-preserved",
  });
});

test("2. module imports support relative paths (`use ./lib/http`), aliases (`as`), and package paths (`use acp/client`)", () => {
  const dir = mkdtempSync(join(tmpdir(), "statescript-mod-"));
  try {
    mkdirSync(join(dir, "packages", "acp"), { recursive: true });
    mkdirSync(join(dir, "helpers"), { recursive: true });

    writeFileSync(
      join(dir, "packages", "acp", "client.st"),
      `
fn makePrompt(text: str) -> str {
  "{\\"method\\":\\"session/prompt\\",\\"text\\":\\"\${text}\\"}"
}
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "helpers", "math.st"),
      `
fn double(n: int) -> int { n * 2 }
`,
      "utf8",
    );

    const src = `
use acp/client
use ./helpers/math as m

p = client.makePrompt("hi")
d1 = m.double(21)
d2 = double(10)
return { prompt: p, d1: d1, d2: d2 }
`;

    const { wasm } = compile(src, { baseDir: dir });
    const res = initMachine(wasm);
    assert.deepEqual(res.output, {
      prompt: '{"method":"session/prompt","text":"hi"}',
      d1: 42,
      d2: 20,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. createLiveMachine reuses compiled WASM instance and delivers high-throughput in-place stepping", () => {
  const src = `
var count = 0
state running {
  on inc(n) { count += n }
}
`;
  const { wasm } = compile(src);
  const live = createLiveMachine(wasm, {}, { recordJournal: false });
  const t0 = performance.now();
  const N = 2000;
  for (let i = 0; i < N; i++) {
    live.step({ name: "inc", args: [1] });
  }
  const dt = performance.now() - t0;
  assert.equal(live.getSnapshot().rootVars.count, N);
  assert.ok(dt < 500, `expected 2000 live WASM steps well under 500ms, took ${dt.toFixed(1)}ms`);
});

test("4. Flow-backed TCP Actor HTTP/1.1 server handles concurrent clients, shared AppStore, informs Metrics, and snapshot persistence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "statescript-flow-srv-"));
  const snapPath = join(dir, "store.json");
  try {
    const src = readFileSync(ACTOR_EXAMPLE, "utf8");
    const prog = resolveProgramImports(parse(src), { baseDir: dirname(ACTOR_EXAMPLE) });

    // Start Server #1
    const srv1 = await serveTcpFlow(prog, { port: 0, snapshotPath: snapPath });
    try {
      const base = `http://127.0.0.1:${srv1.port}`;

      // Stateless /ping handled directly on connection without touching store
      const ping = await fetch(`${base}/ping`, { headers: { Connection: "close" } });
      assert.equal(ping.status, 200);
      assert.equal(await ping.text(), "pong\n");

      // Fire 10 concurrent POST /items requests across separate TCP connections!
      const posts = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          fetch(`${base}/items`, {
            method: "POST",
            headers: { Connection: "close" },
            body: `item-${i}`,
          }).then(async (r) => ({ status: r.status, body: await r.json() })),
        ),
      );
      for (const p of posts) assert.equal(p.status, 201);

      // Verify serialized shared state: exactly 10 items, 10 hits (no lost updates!)
      const hitsRes = await fetch(`${base}/hits`, { headers: { Connection: "close" } });
      assert.equal(hitsRes.status, 200);
      assert.deepEqual(await hitsRes.json(), { totalHits: 11, items: 10 });

      // Non-blocking `informs` observer saw all 11 store replies!
      assert.equal(srv1.getActorSnapshot("metrics")?.rootVars.repliesObserved, 11);
    } finally {
      await srv1.close(); // persists snapshot to snapPath!
    }

    // Start Server #2 from saved snapshot -> shared actor state survives restart!
    const srv2 = await serveTcpFlow(prog, { port: 0, snapshotPath: snapPath });
    try {
      const base2 = `http://127.0.0.1:${srv2.port}`;
      const resAfterRestart = await fetch(`${base2}/hits`, { headers: { Connection: "close" } });
      assert.equal(resAfterRestart.status, 200);
      assert.deepEqual(await resAfterRestart.json(), { totalHits: 12, items: 10 });
      assert.equal(srv2.getActorSnapshot("metrics")?.rootVars.repliesObserved, 12);
    } finally {
      await srv2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
