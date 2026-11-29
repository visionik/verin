import assert from "node:assert/strict";
import { execFileSync, spawn as spawnChild } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DurableRuntime, startWorkerHttpServer } from "../src/index.ts";

const ORDER_V1 = `
version "1.0.0"
var total: num = 0
var approved: bool = false

view summary() {
  return { total, approved }
}

state pending {
  on add(amount: num) {
    total = total + amount
  }
  on approve() {
    approved = true
    -> processing
  }
  after 500ms -> expired
}

state processing {
  on ship(tracking: str) {
    -> shipped(tracking)
  }
}

final state shipped(tracking: str)
final state expired
`;

const ORDER_V2 = `
version "2.0.0"
var total: num = 0
var approved: bool = false
var tier: str = "standard"

view summary() {
  return { total, approved, tier }
}

migrate from "1.0.0" {
  if total >= 100 {
    tier = "vip"
  } else {
    tier = "standard"
  }
}

state pending {
  on add(amount: num) {
    total = total + amount
  }
  on approve() {
    approved = true
    -> processing
  }
  after 500ms -> expired
}

state processing {
  on ship(tracking: str) {
    -> shipped(tracking)
  }
}

final state shipped(tracking: str)
final state expired
`;

const HEARTBEAT_AND_TIMEOUT = `
var beats: num = 0

view getBeats() {
  return beats
}

state active {
  every 100ms {
    beats = beats + 1
  }
  after 350ms {
    -> timed_out(beats)
  }
}

final state timed_out(totalBeats: num)
`;

const UNSAFE_DEADLOCK = `
var x: num = 0
invariant x >= 0

state stuck {
  on bad() {
    x = -5
  }
}

final state never_reached
`;

test("DurableRuntime: register + verify gate + spawn + idempotent send + pure views", () => {
  let clock = 1_700_000_000_000;
  const rt = new DurableRuntime({ dbPath: ":memory:", now: () => clock });
  try {
    const wf = rt.register("order", ORDER_V1, { verify: true });
    assert.equal(wf.name, "order");
    assert.equal(wf.version, "1.0.0");
    assert.equal(wf.verifyResult?.ok, true);

    assert.throws(
      () => rt.register("unsafe", UNSAFE_DEADLOCK, { verify: true }),
      /failed verification/,
    );

    const spawned = rt.spawn("order", "ord-1", {}, { idempotent: true });
    assert.equal(spawned.created, true);
    assert.equal(spawned.record.state, "pending");
    assert.equal(spawned.record.nextTimerMs, clock + 500);

    // Idempotent spawn returns existing without error
    const spawnedAgain = rt.spawn("order", "ord-1", {}, { idempotent: true });
    assert.equal(spawnedAgain.created, false);
    assert.equal(spawnedAgain.deduplicated, true);

    // Idempotent event delivery: same key only adds 40 once!
    const e1 = rt.send("ord-1", "add", [40], { idempotencyKey: "k-1" });
    assert.equal(e1.ok, true);
    assert.equal(e1.deduplicated, false);
    const e1Dup = rt.send("ord-1", "add", [40], { idempotencyKey: "k-1" });
    assert.equal(e1Dup.ok, true);
    assert.equal(e1Dup.deduplicated, true);

    rt.send("ord-1", "add", [75], { idempotencyKey: "k-2" });
    const summary = rt.query("ord-1", "summary") as { total: number; approved: boolean };
    assert.deepEqual(summary, { total: 115, approved: false });

    // Refused event is logged cleanly without corrupting state
    const refused = rt.send("ord-1", "ship", ["TRK-1"]);
    assert.equal(refused.ok, false);
    assert.ok(refused.stepResult.refused);
    assert.equal(refused.record.state, "pending");

    // Advance to final state
    rt.send("ord-1", "approve");
    const done = rt.send("ord-1", "ship", ["TRK-99"]);
    assert.equal(done.ok, true);
    assert.equal(done.record.done, true);
    assert.equal(done.record.state, "shipped");
    assert.equal(done.stepResult.output, "TRK-99");
    assert.equal(done.record.nextTimerMs, null);

    const audit = rt.replay("ord-1");
    assert.equal(audit.ok, true);
    assert.equal(audit.journalVerification.ok, true);
    assert.ok(audit.journalLength >= 4);
    assert.equal(audit.eventLogLength, 5); // add(40), add(75), refused ship, approve, ship
  } finally {
    rt.close();
  }
});

test("DurableRuntime: concurrent `every` heartbeat + `after` timeout deadlines are exact", () => {
  let clock = 10_000;
  const rt = new DurableRuntime({ dbPath: ":memory:", now: () => clock });
  try {
    rt.register("heartbeat", HEARTBEAT_AND_TIMEOUT);
    const spawned = rt.spawn("heartbeat", "hb-1");
    assert.equal(spawned.record.timers.length, 2);
    assert.equal(spawned.record.nextTimerMs, 10_100);

    // Tick before due: nothing fires
    assert.equal(rt.tick(10_050).fired, 0);

    // 10_100: beat 1
    clock = 10_100;
    const t1 = rt.tick(clock);
    assert.equal(t1.fired, 1);
    assert.equal(rt.query("hb-1", "getBeats"), 1);

    // 10_200: beat 2
    clock = 10_200;
    assert.equal(rt.tick(clock).fired, 1);
    assert.equal(rt.query("hb-1", "getBeats"), 2);

    // 10_300: beat 3
    clock = 10_300;
    assert.equal(rt.tick(clock).fired, 1);
    assert.equal(rt.query("hb-1", "getBeats"), 3);

    // 10_350: `after 350ms` preserved its original entry deadline and fires now!
    clock = 10_350;
    const tFinal = rt.tick(clock);
    assert.equal(tFinal.fired, 1);
    assert.equal(tFinal.outcomes[0].toState, "timed_out");
    assert.equal(tFinal.outcomes[0].done, true);

    const rec = rt.get("hb-1")!;
    assert.equal(rec.done, true);
    assert.equal(rec.snapshot.output, 3);
    assert.equal(rec.nextTimerMs, null);
  } finally {
    rt.close();
  }
});

test("DurableRuntime: live v1 -> v2 migration + migrateAll + SHA-256 tamper detection", () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-durable-mig-"));
  const dbPath = join(dir, "runtime.db");
  try {
    const rt = new DurableRuntime({ dbPath });
    rt.register("order", ORDER_V1);
    rt.spawn("order", "ord-vip");
    rt.send("ord-vip", "add", [150]);
    rt.spawn("order", "ord-std");
    rt.send("ord-std", "add", [25]);

    rt.register("order", ORDER_V2);
    const migRes = rt.migrateAll("order", "2.0.0");
    assert.equal(migRes.migrated, 2);
    assert.equal(migRes.errors.length, 0);

    assert.deepEqual(rt.query("ord-vip", "summary"), { total: 150, approved: false, tier: "vip" });
    assert.deepEqual(rt.query("ord-std", "summary"), { total: 25, approved: false, tier: "standard" });
    assert.equal(rt.replay("ord-vip").ok, true);
    rt.close();

    // Tamper directly with snapshot_json in SQLite and verify replay catches it!
    const rawDb = new DatabaseSync(dbPath);
    const row = rawDb.prepare("SELECT snapshot_json FROM instances WHERE id = ?").get("ord-vip") as {
      snapshot_json: string;
    };
    const tampered = JSON.parse(row.snapshot_json);
    tampered.journal[0].toState = "hacked";
    rawDb.prepare("UPDATE instances SET snapshot_json = ? WHERE id = ?").run(JSON.stringify(tampered), "ord-vip");
    rawDb.close();

    const rt2 = new DurableRuntime({ dbPath });
    const audit = rt2.replay("ord-vip");
    assert.equal(audit.ok, false);
    assert.match(audit.journalVerification.error ?? "", /Tampered journal entry/);
    rt2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DurableRuntime: HTTP Worker Server endpoints + Idempotency-Key header", async () => {
  const rt = new DurableRuntime({ dbPath: ":memory:" });
  const srv = await startWorkerHttpServer(rt, { host: "127.0.0.1", port: 0, pollMs: 0 });
  try {
    const reg = await fetch(`${srv.url}/workflows`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "order", source: ORDER_V1, verify: true }),
    });
    assert.equal(reg.status, 201);

    const spawnRes = await fetch(`${srv.url}/instances`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workflow: "order", id: "http-1" }),
    });
    assert.equal(spawnRes.status, 201);

    const ev1 = await fetch(`${srv.url}/instances/http-1/events`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "req-abc" },
      body: JSON.stringify({ event: "add", args: [50] }),
    });
    assert.equal(ev1.status, 200);
    const ev1Body = (await ev1.json()) as { deduplicated: boolean };
    assert.equal(ev1Body.deduplicated, false);

    // Retry with same Idempotency-Key header
    const ev1Retry = await fetch(`${srv.url}/instances/http-1/events`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "req-abc" },
      body: JSON.stringify({ event: "add", args: [50] }),
    });
    const ev1RetryBody = (await ev1Retry.json()) as { deduplicated: boolean };
    assert.equal(ev1RetryBody.deduplicated, true);

    const viewRes = await fetch(`${srv.url}/instances/http-1/views/summary`);
    const viewBody = (await viewRes.json()) as { value: { total: number; approved: boolean } };
    assert.deepEqual(viewBody.value, { total: 50, approved: false });

    const replayRes = await fetch(`${srv.url}/instances/http-1/replay`);
    const replayBody = (await replayRes.json()) as { ok: boolean };
    assert.equal(replayBody.ok, true);

    const cancelRes = await fetch(`${srv.url}/instances/http-1/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "user_cancelled" }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelBody = (await cancelRes.json()) as { record: { done: boolean } };
    assert.equal(cancelBody.record.done, true);
  } finally {
    await srv.close();
    rt.close();
  }
});

test("DurableRuntime: real SIGKILL crash recovery + CLI spawn/send/ps/replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-sigkill-"));
  const dbPath = join(dir, "durable.db");
  const wfPath = join(dir, "order.verin");
  const cliPath = resolve("src/cli.ts");
  writeFileSync(
    wfPath,
    `
version "1.0.0"
var count: num = 0
state armed {
  on bump(n: num) {
    count = count + n
  }
  on start_timer() -> waiting
}
state waiting {
  after 200ms {
    -> finished(count)
  }
}
final state finished(total: num)
`,
  );

  // Use a random high port for the worker child process
  const port = 29000 + Math.floor(Math.random() * 10000);
  const startWorker = () =>
    spawnChild(process.execPath, [cliPath, "worker", wfPath, "--db", dbPath, "--port", String(port), "--poll-ms", "40"], {
      stdio: ["ignore", "pipe", "pipe"],
    });

  const waitHealthy = async (timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`);
        if (r.ok) return;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error("Worker did not become healthy in time");
  };

  let child1 = startWorker();
  let child2: ReturnType<typeof startWorker> | null = null;
  try {
    await waitHealthy();

    // Spawn & mutate via CLI commands against the live SQLite DB!
    const spawnOut = JSON.parse(
      execFileSync(process.execPath, [cliPath, "spawn", "order", "--db", dbPath, "--id", "crash-1"], {
        encoding: "utf8",
      }),
    ) as { id: string; state: string };
    assert.equal(spawnOut.id, "crash-1");
    assert.equal(spawnOut.state, "armed");

    execFileSync(
      process.execPath,
      [cliPath, "send", "crash-1", "bump:42", "--db", dbPath, "--key", "bump-once"],
      { encoding: "utf8" },
    );

    // Arm the 200ms durable timer via HTTP (1ms) and immediately SIGKILL worker #1!
    const armRes = await fetch(`http://127.0.0.1:${port}/instances/crash-1/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "start_timer" }),
    });
    assert.equal(armRes.status, 200);

    // HARD CRASH the worker with SIGKILL!
    child1.kill("SIGKILL");
    await new Promise<void>((res) => child1.once("exit", () => res()));

    // Wait past the 200ms timer deadline while worker is completely dead
    await new Promise((r) => setTimeout(r, 280));

    // Restart a brand-new worker process on the same SQLite DB
    child2 = startWorker();
    await waitHealthy();

    // Poll briefly for the restarted worker's timer loop to pick up and fire the overdue timer
    const deadline = Date.now() + 3000;
    let finalState = "";
    let finalOutput: unknown = null;
    while (Date.now() < deadline) {
      const r = await fetch(`http://127.0.0.1:${port}/instances/crash-1`);
      const body = (await r.json()) as { state: string; done: boolean; snapshot: { output: unknown } };
      if (body.done) {
        finalState = body.state;
        finalOutput = body.snapshot.output;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }

    assert.equal(finalState, "finished");
    assert.equal(finalOutput, 42);

    // Verify `verin ps --json` and `verin replay --json`
    const psOut = JSON.parse(
      execFileSync(process.execPath, [cliPath, "ps", "--db", dbPath, "--json"], { encoding: "utf8" }),
    ) as Array<{ id: string; state: string; done: boolean }>;
    assert.equal(psOut.length, 1);
    assert.equal(psOut[0].id, "crash-1");
    assert.equal(psOut[0].done, true);

    const replayOut = JSON.parse(
      execFileSync(process.execPath, [cliPath, "replay", "crash-1", "--db", dbPath, "--json"], { encoding: "utf8" }),
    ) as { ok: boolean; journalVerification: { ok: boolean } };
    assert.equal(replayOut.ok, true);
    assert.equal(replayOut.journalVerification.ok, true);
  } finally {
    child1.kill("SIGKILL");
    child2?.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 50));
    rmSync(dir, { recursive: true, force: true });
  }
});
