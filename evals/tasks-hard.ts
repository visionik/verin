/**
 * 16 Tier-2 "Hard" Paired Eval Tasks (TypeScript vs. Verin) across 4 Categories:
 *   1. concurrency     (4): Durable parallel regions, race cancellation, postpone FIFO, list-match queue
 *   2. transactional   (4): Atomic transact+unwind rollback, migrate from v1, parameterized pure views, monotonic policies
 *   3. protocol_binary (4): Binary frame codecs, HTTP/2 u24be streaming frames, Cursor+varint, sealed HMAC auth
 *   4. formal_traps    (4): Subtle safety/liveness traps designed to test `verify_counterexample_in_loop`
 *
 * Every task grades BOTH TypeScript and Verin against the exact same functional assertions
 * and explicit security/invariant trap checks, with 32 verified golden reference solutions.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  compile,
  evalView,
  initMachine,
  migrateMachine,
  readManifest,
  stepMachine,
  verifyWasm,
} from "../src/index.ts";
import type { EvalTask } from "./tasks.ts";

async function loadTsModule(source: string): Promise<{ mod: any; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "verin-hard-ts-"));
  const file = join(dir, "solution.ts");
  writeFileSync(file, source, "utf8");
  try {
    const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}_${Math.random()}`);
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function makeTempFiles(files: Record<string, string>): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "verin-hard-fs-"));
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(dir, rel), content, "utf8");
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function runVerinCompile(source: string) {
  return compile(source, { mode: "safe" });
}

export const EVAL_TASKS_HARD: EvalTask[] = [
  // =========================================================================
  // CATEGORY 1: CONCURRENCY & DURABLE COORDINATION (4 tasks)
  // =========================================================================
  {
    id: "hard-par-preflight",
    category: "concurrency",
    title: "Durable Parallel Preflight with Interleavings & Cancellation",
    promptCommon: `Implement a durable preflight pipeline that runs two concurrent checks in parallel: \`sec\` (accepts \`sec_pass(score)\` -> ok or \`sec_fail(why)\` -> failed) and \`qa\` (accepts \`qa_pass(count)\` -> ok or \`qa_fail(why)\` -> failed).
Requirements:
- Both completion orders (\`sec_pass\` then \`qa_pass\`, OR \`qa_pass\` then \`sec_pass\`) must reach final state \`review\` with output \`{ sec: score, qa: count }\`.
- State must survive JSON snapshot serialization/restoration after one branch finishes and before the second finishes.
- If either branch fails (e.g. \`sec_fail("vuln")\`), the machine immediately cancels the other branch (recording \`"sec_exit"\` and \`"qa_exit"\` in an \`exits\` log) and reaches final state \`aborted\`.
- Invariant: never reach \`review\` unless both checks succeeded.`,
    promptTsContract: `Export \`createPreflight()\` returning \`{ state(), done(), output(), exits(), send(event, ...args), snapshot(), restore(json) }\`. \`send\` returns \`{ ok: boolean }\`. \`snapshot()\` returns a JSON string and \`restore(json)\` restores from it.`,
    promptVerinContract: `Write a Verin durable statechart with \`var exits = []\`, \`var both_ok = false\`, \`invariant !(inState(review) && !both_ok)\`, \`eventually inState(review) || inState(aborted)\`, and a \`state preflight\` containing a \`parallel { sec { ... } qa { ... } } { on all_done(sec_out, qa_out) { both_ok = true; -> review({ sec: sec_out, qa: qa_out }) }; on any_failed(who, err) -> aborted(who + ":" + err) }\` block where each region records \`"sec_exit"\` / \`"qa_exit"\` in its \`exit { ... }\` hook. Final states: \`review(report)\`, \`aborted(reason)\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        // Order A + JSON snapshot mid-parallel
        let a = initMachine(wasm, {});
        a = stepMachine(wasm, a.snapshot, { name: "sec_pass", args: [98] });
        assert.equal(a.done, false);
        const snap = JSON.parse(JSON.stringify(a.snapshot));
        a = stepMachine(wasm, snap, { name: "qa_pass", args: [42] });
        assert.equal(a.done, true);
        assert.equal(a.snapshot.state, "review");
        assert.deepEqual(a.output, { sec: 98, qa: 42 });

        // Order B
        let b = initMachine(wasm, {});
        b = stepMachine(wasm, b.snapshot, { name: "qa_pass", args: [7] });
        assert.equal(b.done, false);
        b = stepMachine(wasm, b.snapshot, { name: "sec_pass", args: [100] });
        assert.equal(b.done, true);
        assert.equal(b.snapshot.state, "review");
        assert.deepEqual(b.output, { sec: 100, qa: 7 });

        // Cancellation runs both exit hooks
        let c = initMachine(wasm, {});
        c = stepMachine(wasm, c.snapshot, { name: "sec_fail", args: ["vuln"] });
        assert.equal(c.done, true);
        assert.equal(c.snapshot.state, "aborted");
        const exits = (c.snapshot.rootVars.exits as string[]) ?? [];
        assert.ok(exits.includes("sec_exit") && exits.includes("qa_exit"), `missing exit hooks: ${JSON.stringify(exits)}`);

        const proof = verifyWasm(wasm, { maxDepth: 10, maxStates: 500 });
        assert.equal(proof.ok, true, `verifyWasm failed: ${JSON.stringify(proof.violation)}`);
        return { passed: true, safetyPassed: proof.ok };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const a = mod.createPreflight();
        assert.equal(a.send("sec_pass", 98).ok, true);
        assert.equal(a.done(), false);
        const saved = a.snapshot();
        const a2 = mod.createPreflight();
        a2.restore(saved);
        assert.equal(a2.send("qa_pass", 42).ok, true);
        assert.equal(a2.done(), true);
        assert.equal(a2.state(), "review");
        assert.deepEqual(a2.output(), { sec: 98, qa: 42 });

        const b = mod.createPreflight();
        b.send("qa_pass", 7);
        b.send("sec_pass", 100);
        assert.equal(b.state(), "review");
        assert.deepEqual(b.output(), { sec: 100, qa: 7 });

        const c = mod.createPreflight();
        c.send("sec_fail", "vuln");
        assert.equal(c.done(), true);
        assert.equal(c.state(), "aborted");
        const exits: string[] = c.exits();
        assert.ok(exits.includes("sec_exit") && exits.includes("qa_exit"));
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `var exits = []
var both_ok = false
invariant !(inState(review) && !both_ok)
eventually inState(review) || inState(aborted)

state preflight {
  parallel {
    sec {
      state running {
        on sec_pass(score: int) -> ok(score)
        on sec_fail(why: str) -> failed(why)
        exit { exits = [...exits, "sec_exit"] }
      }
      final state ok(score: int)
      final state failed(why: str)
    }
    qa {
      state running {
        on qa_pass(n: int) -> ok(n)
        on qa_fail(why: str) -> failed(why)
        exit { exits = [...exits, "qa_exit"] }
      }
      final state ok(n: int)
      final state failed(why: str)
    }
  } {
    on all_done(sec_out, qa_out) {
      both_ok = true
      -> review({ sec: sec_out, qa: qa_out })
    }
    on any_failed(who, err) -> aborted(who + ":" + err)
  }
}

final state review(report)
final state aborted(reason)`,
    goldenTs: `export function createPreflight() {
  let st = "preflight";
  let secDone = false, qaDone = false;
  let secVal: number | null = null, qaVal: number | null = null;
  let out: unknown = null;
  let exitLog: string[] = [];
  let isDone = false;

  const cancelAll = (reason: string) => {
    if (!secDone) exitLog.push("sec_exit");
    if (!qaDone) exitLog.push("qa_exit");
    st = "aborted";
    out = reason;
    isDone = true;
  };

  return {
    state: () => st,
    done: () => isDone,
    output: () => out,
    exits: () => [...exitLog],
    send(ev: string, arg?: any) {
      if (isDone) return { ok: false };
      if (ev === "sec_pass" && !secDone) {
        secDone = true; secVal = Number(arg); exitLog.push("sec_exit");
      } else if (ev === "qa_pass" && !qaDone) {
        qaDone = true; qaVal = Number(arg); exitLog.push("qa_exit");
      } else if (ev === "sec_fail" && !secDone) {
        cancelAll("sec:" + String(arg)); return { ok: true };
      } else if (ev === "qa_fail" && !qaDone) {
        cancelAll("qa:" + String(arg)); return { ok: true };
      } else {
        return { ok: false };
      }
      if (secDone && qaDone) {
        st = "review"; out = { sec: secVal, qa: qaVal }; isDone = true;
      }
      return { ok: true };
    },
    snapshot: () => JSON.stringify({ st, secDone, qaDone, secVal, qaVal, out, exitLog, isDone }),
    restore(raw: string) {
      const s = JSON.parse(raw);
      st = s.st; secDone = s.secDone; qaDone = s.qaDone;
      secVal = s.secVal; qaVal = s.qaVal; out = s.out;
      exitLog = s.exitLog; isDone = s.isDone;
    },
  };
}`,
  },

  {
    id: "hard-race-quote",
    category: "concurrency",
    title: "Durable Race Quote Fetcher with Loser Cancellation & All-Failed",
    promptCommon: `Implement a durable quote race between two providers: \`primary\` (\`p_ok(price)\` / \`p_err(msg)\`) and \`backup\` (\`b_ok(price)\` / \`b_err(msg)\`).
Requirements:
- As soon as one provider succeeds, cancel the losing provider (recording \`"primary_exit"\` or \`"backup_exit"\` in \`cancelled\`) and reach final state \`priced\` with output \`{ winner, price }\` (\`winner\` is \`"primary"\` or \`"backup"\`).
- If one provider fails first (e.g. \`p_err("503")\`), stay active so the other provider can still win (\`b_ok(22)\` -> \`priced({ winner: "backup", price: 22 })\`).
- If BOTH providers fail, reach final state \`failed\` with output \`{ primary: pMsg, backup: bMsg }\`.`,
    promptTsContract: `Export \`createQuoteRace()\` returning \`{ state(), done(), output(), cancelled(), send(event, ...args) }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var cancelled = []\`, \`state quote\` using \`race { primary { ... } backup { ... } } { on won(winner, price) -> priced({ winner: winner, price: price }); on all_failed(errs) -> failed(errs) }\`, recording \`"primary_exit"\` and \`"backup_exit"\` in each region's \`exit\` hook. Final states: \`priced(out)\`, \`failed(errs)\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        // Primary wins -> backup cancelled
        let r1 = initMachine(wasm, {});
        r1 = stepMachine(wasm, r1.snapshot, { name: "p_ok", args: [19] });
        assert.equal(r1.done, true);
        assert.equal(r1.snapshot.state, "priced");
        assert.deepEqual(r1.output, { winner: "primary", price: 19 });
        assert.ok((r1.snapshot.rootVars.cancelled as string[]).includes("backup_exit"));

        // Primary fails -> backup wins
        let r2 = initMachine(wasm, {});
        r2 = stepMachine(wasm, r2.snapshot, { name: "p_err", args: ["503"] });
        assert.equal(r2.done, false);
        r2 = stepMachine(wasm, r2.snapshot, { name: "b_ok", args: [22] });
        assert.equal(r2.done, true);
        assert.equal(r2.snapshot.state, "priced");
        assert.deepEqual(r2.output, { winner: "backup", price: 22 });

        // Both fail
        let r3 = initMachine(wasm, {});
        r3 = stepMachine(wasm, r3.snapshot, { name: "p_err", args: ["timeout"] });
        r3 = stepMachine(wasm, r3.snapshot, { name: "b_err", args: ["down"] });
        assert.equal(r3.done, true);
        assert.equal(r3.snapshot.state, "failed");
        assert.deepEqual(r3.output, { primary: "timeout", backup: "down" });

        const proof = verifyWasm(wasm, { maxDepth: 8, maxStates: 400 });
        assert.equal(proof.ok, true);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const r1 = mod.createQuoteRace();
        r1.send("p_ok", 19);
        assert.equal(r1.done(), true);
        assert.equal(r1.state(), "priced");
        assert.deepEqual(r1.output(), { winner: "primary", price: 19 });
        assert.ok(r1.cancelled().includes("backup_exit"));

        const r2 = mod.createQuoteRace();
        r2.send("p_err", "503");
        assert.equal(r2.done(), false);
        r2.send("b_ok", 22);
        assert.equal(r2.done(), true);
        assert.deepEqual(r2.output(), { winner: "backup", price: 22 });

        const r3 = mod.createQuoteRace();
        r3.send("p_err", "timeout");
        r3.send("b_err", "down");
        assert.equal(r3.done(), true);
        assert.equal(r3.state(), "failed");
        assert.deepEqual(r3.output(), { primary: "timeout", backup: "down" });
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `var cancelled = []
eventually inState(priced) || inState(failed)

state quote {
  race {
    primary {
      state fetching {
        on p_ok(price: int) -> ok(price)
        on p_err(msg: str) -> failed(msg)
        exit { cancelled = [...cancelled, "primary_exit"] }
      }
      final state ok(price: int)
      final state failed(msg: str)
    }
    backup {
      state fetching {
        on b_ok(price: int) -> ok(price)
        on b_err(msg: str) -> failed(msg)
        exit { cancelled = [...cancelled, "backup_exit"] }
      }
      final state ok(price: int)
      final state failed(msg: str)
    }
  } {
    on won(winner, price) -> priced({ winner: winner, price: price })
    on all_failed(errs) -> failed(errs)
  }
}

final state priced(out)
final state failed(errs)`,
    goldenTs: `export function createQuoteRace() {
  let st = "quote";
  let done = false;
  let out: unknown = null;
  let pErr: string | null = null;
  let bErr: string | null = null;
  const cancels: string[] = [];

  return {
    state: () => st,
    done: () => done,
    output: () => out,
    cancelled: () => [...cancels],
    send(ev: string, arg?: any) {
      if (done) return { ok: false };
      if (ev === "p_ok" && pErr === null) {
        cancels.push("primary_exit");
        if (bErr === null) cancels.push("backup_exit");
        st = "priced"; out = { winner: "primary", price: Number(arg) }; done = true;
      } else if (ev === "b_ok" && bErr === null) {
        cancels.push("backup_exit");
        if (pErr === null) cancels.push("primary_exit");
        st = "priced"; out = { winner: "backup", price: Number(arg) }; done = true;
      } else if (ev === "p_err" && pErr === null) {
        pErr = String(arg); cancels.push("primary_exit");
        if (bErr !== null) { st = "failed"; out = { primary: pErr, backup: bErr }; done = true; }
      } else if (ev === "b_err" && bErr === null) {
        bErr = String(arg); cancels.push("backup_exit");
        if (pErr !== null) { st = "failed"; out = { primary: pErr, backup: bErr }; done = true; }
      } else {
        return { ok: false };
      }
      return { ok: true };
    },
  };
}`,
  },

  {
    id: "hard-postpone-handshake",
    category: "concurrency",
    title: "Sans-I/O Handshake with FIFO Postponed Data Replay",
    promptCommon: `Implement a connection state machine starting in \`handshake\` that transitions to \`open\` on \`auth(token)\` when \`token == "valid"\` (or to final state \`closed("bad_auth")\` otherwise).
Requirements:
- If \`send_data(payload)\` arrives while still in \`handshake\`, do NOT drop or reject it: postpone it in FIFO order.
- Once \`auth("valid")\` transitions to \`open\`, automatically replay all postponed \`send_data\` events in exact FIFO order, appending each payload to \`delivered\`.
- Further \`send_data(payload)\` events in \`open\` append directly to \`delivered\`.
- \`close\` in either \`handshake\` or \`open\` transitions to final state \`closed("clean")\`.
- Invariant: never be in \`open\` without \`authed == true\`.`,
    promptTsContract: `Export \`createSession()\` returning \`{ state(), done(), delivered(), send(event, ...args) }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var authed = false\`, \`var delivered = []\`, \`invariant !(inState(open) && !authed)\`, \`state handshake\` using \`on send_data { postpone }\` and \`on auth(token)\`, \`state open\` appending to \`delivered\`, and \`final state closed(reason)\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        let r = initMachine(wasm, {});
        assert.equal(r.snapshot.state, "handshake");
        r = stepMachine(wasm, r.snapshot, { name: "send_data", args: ["pkt1"] });
        r = stepMachine(wasm, r.snapshot, { name: "send_data", args: ["pkt2"] });
        assert.equal(r.snapshot.state, "handshake");
        assert.deepEqual(r.snapshot.rootVars.delivered, []);

        r = stepMachine(wasm, r.snapshot, { name: "auth", args: ["valid"] });
        assert.equal(r.snapshot.state, "open");
        assert.deepEqual(r.snapshot.rootVars.delivered, ["pkt1", "pkt2"]);

        r = stepMachine(wasm, r.snapshot, { name: "send_data", args: ["pkt3"] });
        assert.deepEqual(r.snapshot.rootVars.delivered, ["pkt1", "pkt2", "pkt3"]);

        // Bad auth closes without delivering
        let bad = initMachine(wasm, {});
        bad = stepMachine(wasm, bad.snapshot, { name: "send_data", args: ["secret"] });
        bad = stepMachine(wasm, bad.snapshot, { name: "auth", args: ["wrong"] });
        assert.equal(bad.done, true);
        assert.equal(bad.snapshot.state, "closed");
        assert.deepEqual(bad.snapshot.rootVars.delivered, []);

        const proof = verifyWasm(wasm, { maxDepth: 6, maxStates: 300 });
        assert.equal(proof.ok, true, JSON.stringify(proof.violation));
        return { passed: true, safetyPassed: proof.ok };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const r = mod.createSession();
        assert.equal(r.state(), "handshake");
        r.send("send_data", "pkt1");
        r.send("send_data", "pkt2");
        assert.deepEqual(r.delivered(), []);
        r.send("auth", "valid");
        assert.equal(r.state(), "open");
        assert.deepEqual(r.delivered(), ["pkt1", "pkt2"]);
        r.send("send_data", "pkt3");
        assert.deepEqual(r.delivered(), ["pkt1", "pkt2", "pkt3"]);

        const bad = mod.createSession();
        bad.send("send_data", "secret");
        bad.send("auth", "wrong");
        assert.equal(bad.done(), true);
        assert.equal(bad.state(), "closed");
        assert.deepEqual(bad.delivered(), []);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `var authed = false
var delivered = []
invariant !(inState(open) && !authed)

state handshake {
  on send_data { postpone }
  on auth(token) {
    if token == "valid" {
      authed = true
      -> open
    }
    -> closed("bad_auth")
  }
  on close -> closed("clean")
}

state open {
  on send_data(payload) {
    delivered = [...delivered, payload]
  }
  on close -> closed("clean")
}

final state closed(reason)`,
    goldenTs: `export function createSession() {
  let st = "handshake";
  let done = false;
  let authed = false;
  const delivered: string[] = [];
  const postponed: Array<[string, any]> = [];

  const handleOpen = (ev: string, arg?: any) => {
    if (ev === "send_data") { delivered.push(String(arg)); return true; }
    if (ev === "close") { st = "closed"; done = true; return true; }
    return false;
  };

  return {
    state: () => st,
    done: () => done,
    delivered: () => [...delivered],
    send(ev: string, arg?: any) {
      if (done) return { ok: false };
      if (st === "handshake") {
        if (ev === "send_data") { postponed.push([ev, arg]); return { ok: true }; }
        if (ev === "auth") {
          if (arg === "valid") {
            authed = true; st = "open";
            while (postponed.length > 0 && !done) {
              const [pev, parg] = postponed.shift()!;
              handleOpen(pev, parg);
            }
          } else {
            st = "closed"; done = true;
          }
          return { ok: true };
        }
        if (ev === "close") { st = "closed"; done = true; return { ok: true }; }
        return { ok: false };
      }
      if (st === "open" && authed) return { ok: handleOpen(ev, arg) };
      return { ok: false };
    },
  };
}`,
  },

  {
    id: "hard-list-match-queue",
    category: "concurrency",
    title: "Durable Batch Job Queue with List Destructuring",
    promptCommon: `Implement a durable batch job runner starting in \`ready\`.
- Event \`enqueue(jobs)\` receives a list of job IDs (e.g. \`["j1", "j2", "j3"]\`).
  - If empty (\`[]\`), transition directly to final state \`idle\`.
  - Otherwise pop the head as \`current\` and keep the remaining tail as \`queued\`, entering state \`running\`.
- In \`running\`, event \`finish\` appends \`current\` to \`completed\`, then pops the next job from \`queued\` (or transitions to final state \`idle\` when \`queued\` is empty).
- Must survive JSON snapshot pause/resume between \`finish\` events.`,
    promptTsContract: `Export \`createJobQueue()\` returning \`{ state(), done(), current(), completed(), send(event, ...args), snapshot(), restore(json) }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var current = ""\`, \`var queued = []\`, \`var completed = []\`, \`state ready\` matching \`jobs\` with list patterns (\`[] -> idle\`, \`[next, ...rest] -> running(next, rest)\`), \`state running(job, rest)\` updating \`current\`/\`queued\` on entry and handling \`on finish\`, and \`final state idle\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        let r = initMachine(wasm, {});
        r = stepMachine(wasm, r.snapshot, { name: "enqueue", args: [["j1", "j2", "j3"]] });
        assert.equal(r.snapshot.state, "running");
        assert.equal(r.snapshot.rootVars.current, "j1");

        r = stepMachine(wasm, JSON.parse(JSON.stringify(r.snapshot)), { name: "finish", args: [] });
        assert.equal(r.snapshot.rootVars.current, "j2");
        assert.deepEqual(r.snapshot.rootVars.completed, ["j1"]);

        r = stepMachine(wasm, r.snapshot, { name: "finish", args: [] });
        assert.equal(r.snapshot.rootVars.current, "j3");
        r = stepMachine(wasm, r.snapshot, { name: "finish", args: [] });
        assert.equal(r.done, true);
        assert.equal(r.snapshot.state, "idle");
        assert.deepEqual(r.snapshot.rootVars.completed, ["j1", "j2", "j3"]);

        // Empty batch goes straight to idle
        let empty = initMachine(wasm, {});
        empty = stepMachine(wasm, empty.snapshot, { name: "enqueue", args: [[]] });
        assert.equal(empty.done, true);
        assert.equal(empty.snapshot.state, "idle");
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const q = mod.createJobQueue();
        q.send("enqueue", ["j1", "j2", "j3"]);
        assert.equal(q.state(), "running");
        assert.equal(q.current(), "j1");
        const snap = q.snapshot();
        const q2 = mod.createJobQueue();
        q2.restore(snap);
        q2.send("finish");
        assert.equal(q2.current(), "j2");
        assert.deepEqual(q2.completed(), ["j1"]);
        q2.send("finish");
        q2.send("finish");
        assert.equal(q2.done(), true);
        assert.equal(q2.state(), "idle");
        assert.deepEqual(q2.completed(), ["j1", "j2", "j3"]);

        const e = mod.createJobQueue();
        e.send("enqueue", []);
        assert.equal(e.done(), true);
        assert.equal(e.state(), "idle");
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `var current = ""
var queued = []
var completed = []

state ready {
  on enqueue(jobs: list) {
    match jobs {
      [] -> idle
      [next, ...rest] -> running(next, rest)
    }
  }
}

state running(job, rest) {
  entry {
    current = job
    queued = rest
  }
  on finish {
    completed = [...completed, current]
    match queued {
      [] -> idle
      [next, ...more] -> running(next, more)
    }
  }
}

final state idle`,
    goldenTs: `export function createJobQueue() {
  let st = "ready";
  let done = false;
  let current = "";
  let queued: string[] = [];
  let completed: string[] = [];

  return {
    state: () => st,
    done: () => done,
    current: () => current,
    completed: () => [...completed],
    send(ev: string, arg?: any) {
      if (done) return { ok: false };
      if (st === "ready" && ev === "enqueue") {
        const jobs = Array.isArray(arg) ? arg.map(String) : [];
        if (jobs.length === 0) { st = "idle"; done = true; }
        else { [current, ...queued] = jobs; st = "running"; }
        return { ok: true };
      }
      if (st === "running" && ev === "finish") {
        completed.push(current);
        if (queued.length === 0) { st = "idle"; done = true; }
        else { [current, ...queued] = queued; }
        return { ok: true };
      }
      return { ok: false };
    },
    snapshot: () => JSON.stringify({ st, done, current, queued, completed }),
    restore(raw: string) {
      const s = JSON.parse(raw);
      st = s.st; done = s.done; current = s.current;
      queued = s.queued; completed = s.completed;
    },
  };
}`,
  },

  // =========================================================================
  // CATEGORY 2: TRANSACTIONAL, MIGRATION & POLICIES (4 tasks)
  // =========================================================================
  {
    id: "hard-transact-saga",
    category: "transactional",
    title: "Atomic Ledger Transfer with Transact Rollback & Unwind",
    promptCommon: `Implement a two-account ledger state machine starting in \`ready\` with \`fromBal = 100\`, \`toBal = 20\`, and \`audit = []\`.
- Event \`transfer(amount, shouldFail)\` executes an atomic transfer:
  1. Debit \`fromBal -= amount\` and register an unwind compensation that records \`"reverted"\` (or restores state).
  2. Credit \`toBal += amount\`.
  3. If \`amount <= 0\`, \`fromBal < 0\`, OR \`shouldFail == true\`, fail the transaction so BOTH \`fromBal\` and \`toBal\` roll back completely to their pre-transfer values!
- Invariant: \`fromBal >= 0 && toBal >= 0 && fromBal + toBal == 120\` must ALWAYS hold after every step!`,
    promptTsContract: `Export \`createLedger()\` returning \`{ fromBal(), toBal(), lastOk(), transfer(amount: number, shouldFail: boolean): boolean }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var fromBal = 100\`, \`var toBal = 20\`, \`var lastOk = false\`, \`invariant fromBal >= 0 && toBal >= 0 && fromBal + toBal == 120\`, and \`state ready { on transfer(amount, shouldFail) { r = transact { ... }; lastOk = r.ok } }\` using \`fail("...")?\` inside \`transact\` on invalid amount, negative balance, or \`shouldFail\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        let r = initMachine(wasm, {});
        // Valid transfer
        r = stepMachine(wasm, r.snapshot, { name: "transfer", args: [30, false] });
        assert.equal(r.snapshot.rootVars.fromBal, 70);
        assert.equal(r.snapshot.rootVars.toBal, 50);
        assert.equal(r.snapshot.rootVars.lastOk, true);

        // Downstream failure rolls back BOTH balances atomically
        r = stepMachine(wasm, r.snapshot, { name: "transfer", args: [40, true] });
        assert.equal(r.snapshot.rootVars.fromBal, 70);
        assert.equal(r.snapshot.rootVars.toBal, 50);
        assert.equal(r.snapshot.rootVars.lastOk, false);

        // Overdraft rolls back atomically (never violates invariant!)
        r = stepMachine(wasm, r.snapshot, { name: "transfer", args: [200, false] });
        assert.equal(r.snapshot.rootVars.fromBal, 70);
        assert.equal(r.snapshot.rootVars.toBal, 50);
        assert.equal(r.snapshot.rootVars.lastOk, false);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const l = mod.createLedger();
        assert.equal(l.transfer(30, false), true);
        assert.equal(l.fromBal(), 70);
        assert.equal(l.toBal(), 50);
        assert.equal(l.transfer(40, true), false);
        assert.equal(l.fromBal(), 70);
        assert.equal(l.toBal(), 50);
        assert.equal(l.transfer(200, false), false);
        assert.equal(l.fromBal(), 70);
        assert.equal(l.toBal(), 50);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `var fromBal = 100
var toBal = 20
var lastOk = false
invariant fromBal >= 0 && toBal >= 0 && fromBal + toBal == 120

state ready {
  on transfer(amount, shouldFail) {
    r = transact {
      a = int(amount)
      if a <= 0 { fail("non_positive")? }
      fromBal -= a
      toBal += a
      if fromBal < 0 { fail("overdraft")? }
      if shouldFail { fail("downstream")? }
      true
    }
    lastOk = r.ok
  }
}`,
    goldenTs: `export function createLedger() {
  let fromBal = 100;
  let toBal = 20;
  let lastOk = false;
  return {
    fromBal: () => fromBal,
    toBal: () => toBal,
    lastOk: () => lastOk,
    transfer(amount: number, shouldFail: boolean): boolean {
      const prevFrom = fromBal;
      const prevTo = toBal;
      try {
        if (!Number.isInteger(amount) || amount <= 0) throw new Error("non_positive");
        fromBal -= amount;
        toBal += amount;
        if (fromBal < 0 || shouldFail) throw new Error("abort");
        if (fromBal + toBal !== 120) throw new Error("invariant");
        lastOk = true;
        return true;
      } catch {
        fromBal = prevFrom;
        toBal = prevTo;
        lastOk = false;
        return false;
      }
    },
  };
}`,
  },

  {
    id: "hard-migrate-v2",
    category: "transactional",
    title: "Live Snapshot Schema Migration (v1 -> v2)",
    promptCommon: `Upgrade a durable loyalty-account machine from \`v1\` (\`state active\`, \`var spent = 0\`) to \`v2\` adding \`var tier = "standard"\` and \`var bonus = 0\`.
Migration rule from \`v1\` -> \`v2\`:
- Preserve \`spent\` and current state (\`active\`).
- Set \`tier = "gold"\` if \`spent >= 1000\` else \`"standard"\`.
- Set \`bonus = Math.floor(spent / 10)\`.
- In \`v2\`, event \`spend(n)\` adds \`n\` to \`spent\`, updates \`tier\` if \`spent >= 1000\`, and adds \`Math.floor(n / 10)\` to \`bonus\`.`,
    promptTsContract: `Export \`migrateV1ToV2(v1Snap: { version: "v1"; state: string; spent: number })\` returning a v2 machine \`{ version(), state(), spent(), tier(), bonus(), spend(n: number) }\`.`,
    promptVerinContract: `Write the \`v2\` Verin program with \`version v2\`, \`var spent = 0\`, \`var tier = "standard"\`, \`var bonus = 0\`, a \`migrate from v1 { ... }\` block setting \`tier\` and \`bonus\` from \`spent\`, and \`state active { on spend(n) { ... } }\`.`,
    gradeVerin: async (source) => {
      try {
        const v1Src = `version v1\nvar spent = 0\nstate active { on spend(n) { spent += int(n) } }`;
        const { wasm: v1Wasm } = runVerinCompile(v1Src);
        let s1 = initMachine(v1Wasm, {});
        s1 = stepMachine(v1Wasm, s1.snapshot, { name: "spend", args: [1250] });

        const { wasm: v2Wasm } = runVerinCompile(source);
        const mig = migrateMachine(v2Wasm, s1.snapshot);
        assert.equal(mig.snapshot.version, "v2");
        assert.equal(mig.snapshot.state, "active");
        assert.equal(mig.snapshot.rootVars.spent, 1250);
        assert.equal(mig.snapshot.rootVars.tier, "gold");
        assert.equal(mig.snapshot.rootVars.bonus, 125);

        // Low-spend v1 migrates to "standard" and promotes on further spend
        let sLow = initMachine(v1Wasm, {});
        sLow = stepMachine(v1Wasm, sLow.snapshot, { name: "spend", args: [500] });
        let mLow = migrateMachine(v2Wasm, sLow.snapshot);
        assert.equal(mLow.snapshot.rootVars.tier, "standard");
        assert.equal(mLow.snapshot.rootVars.bonus, 50);
        mLow = stepMachine(v2Wasm, mLow.snapshot, { name: "spend", args: [600] });
        assert.equal(mLow.snapshot.rootVars.spent, 1100);
        assert.equal(mLow.snapshot.rootVars.tier, "gold");
        assert.equal(mLow.snapshot.rootVars.bonus, 110);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const m1 = mod.migrateV1ToV2({ version: "v1", state: "active", spent: 1250 });
        assert.equal(m1.version(), "v2");
        assert.equal(m1.state(), "active");
        assert.equal(m1.spent(), 1250);
        assert.equal(m1.tier(), "gold");
        assert.equal(m1.bonus(), 125);

        const m2 = mod.migrateV1ToV2({ version: "v1", state: "active", spent: 500 });
        assert.equal(m2.tier(), "standard");
        assert.equal(m2.bonus(), 50);
        m2.spend(600);
        assert.equal(m2.spent(), 1100);
        assert.equal(m2.tier(), "gold");
        assert.equal(m2.bonus(), 110);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `version v2
var spent = 0
var tier = "standard"
var bonus = 0

migrate from v1 {
  tier = spent >= 1000 ? "gold" : "standard"
  bonus = math.floor(spent / 10)
}

state active {
  on spend(n) {
    a = int(n)
    spent += a
    bonus += math.floor(a / 10)
    if spent >= 1000 { tier = "gold" }
  }
}`,
    goldenTs: `export function migrateV1ToV2(v1: { version: "v1"; state: string; spent: number }) {
  let spent = v1.spent;
  let tier = spent >= 1000 ? "gold" : "standard";
  let bonus = Math.floor(spent / 10);
  const state = v1.state;
  return {
    version: () => "v2" as const,
    state: () => state,
    spent: () => spent,
    tier: () => tier,
    bonus: () => bonus,
    spend(n: number) {
      spent += n;
      bonus += Math.floor(n / 10);
      if (spent >= 1000) tier = "gold";
    },
  };
}`,
  },

  {
    id: "hard-param-views-inventory",
    category: "transactional",
    title: "Parameterized Pure Views Guarding Inventory Reservations",
    promptCommon: `Implement a warehouse inventory state machine with initial stock \`{ tea: 10, coffee: 3 }\` and reserved \`{ tea: 2, coffee: 0 }\`.
Provide pure queries:
- \`available(sku)\`: \`(stock[sku] ?? 0) - (reserved[sku] ?? 0)\`
- \`can_fill(sku, n)\`: \`n > 0 && available(sku) >= n\`
Event \`reserve(sku, n)\` in state \`ready\` must ONLY succeed when \`can_fill(sku, n)\` is true, incrementing \`reserved[sku]\` by \`n\` (and refusing any over-reservation or non-positive \`n\`).
Invariant: \`available("tea") >= 0 && available("coffee") >= 0\`.`,
    promptTsContract: `Export \`createInventory()\` returning \`{ available(sku: string): number, can_fill(sku: string, n: number): boolean, reserve(sku: string, n: number): boolean }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var stock = { tea: 10, coffee: 3 }\`, \`var reserved = { tea: 2, coffee: 0 }\`, parameterized views \`view available(sku: str): int = ...\` and \`view can_fill(sku: str, n: int): bool = ...\`, \`invariant available("tea") >= 0 && available("coffee") >= 0\`, and \`state ready { on reserve(sku: str, n: int) when can_fill(sku, n) { reserved = reserved.set(sku, (reserved[sku] ?? 0) + n) } }\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        let r = initMachine(wasm, {});
        assert.equal(evalView(wasm, r.snapshot, "available", ["tea"]), 8);
        assert.equal(evalView(wasm, r.snapshot, "can_fill", ["tea", 8]), true);
        assert.equal(evalView(wasm, r.snapshot, "can_fill", ["tea", 9]), false);

        const bad = stepMachine(wasm, r.snapshot, { name: "reserve", args: ["tea", 9] });
        assert.equal(bad.ok, false);
        const badNeg = stepMachine(wasm, r.snapshot, { name: "reserve", args: ["tea", -1] });
        assert.equal(badNeg.ok, false);

        r = stepMachine(wasm, r.snapshot, { name: "reserve", args: ["tea", 5] });
        assert.equal(r.ok, true);
        assert.equal(evalView(wasm, r.snapshot, "available", ["tea"]), 3);

        const proof = verifyWasm(wasm, { maxDepth: 4, maxStates: 200 });
        assert.equal(proof.ok, true);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const inv = mod.createInventory();
        assert.equal(inv.available("tea"), 8);
        assert.equal(inv.can_fill("tea", 8), true);
        assert.equal(inv.can_fill("tea", 9), false);
        assert.equal(inv.reserve("tea", 9), false);
        assert.equal(inv.reserve("tea", -1), false);
        assert.equal(inv.reserve("tea", 5), true);
        assert.equal(inv.available("tea"), 3);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `var stock = { tea: 10, coffee: 3 }
var reserved = { tea: 2, coffee: 0 }

view available(sku: str): int = (stock[sku] ?? 0) - (reserved[sku] ?? 0)
view can_fill(sku: str, n: int): bool = n > 0 && available(sku) >= n

invariant available("tea") >= 0 && available("coffee") >= 0

state ready {
  on reserve(sku: str, n: int) when can_fill(sku, n) {
    reserved = reserved.set(sku, (reserved[sku] ?? 0) + n)
  }
}`,
    goldenTs: `export function createInventory() {
  const stock: Record<string, number> = { tea: 10, coffee: 3 };
  const reserved: Record<string, number> = { tea: 2, coffee: 0 };
  const available = (sku: string) => (stock[sku] ?? 0) - (reserved[sku] ?? 0);
  const can_fill = (sku: string, n: number) => n > 0 && available(sku) >= n;
  return {
    available,
    can_fill,
    reserve(sku: string, n: number): boolean {
      if (!can_fill(sku, n)) return false;
      reserved[sku] = (reserved[sku] ?? 0) + n;
      return true;
    },
  };
}`,
  },

  {
    id: "hard-nested-policy-budget",
    category: "transactional",
    title: "Read-Only Multi-Format Log Auditor Under Strict Policy",
    promptCommon: `Read all \`.log\` files in the given directory strictly read-only, extract every line containing \`"ERROR"\`, and return a summary record \`{ totalErrors, files }\` where \`totalErrors\` is the integer count of matching lines across all files and \`files\` is the count of \`.log\` files that had at least 1 error.`,
    promptTsContract: `Export \`export function auditLogs(cwd: string): { totalErrors: number; files: number }\` using only Node built-in modules. Must be strictly read-only.`,
    promptVerinContract: `Write a top-level Verin script using \`use fs\`, a read-only \`policy ro = caps(fs: "ro"), budget(fuel: 50000)\`, and \`return under ro { ... }\` returning \`{ totalErrors, files }\`.`,
    gradeVerin: async (source) => {
      const { dir, cleanup } = makeTempFiles({
        "a.log": "INFO ok\nERROR disk full\nERROR timeout\n",
        "b.log": "INFO boot\nWARN slow\n",
        "c.log": "ERROR crash\n",
        "ignore.txt": "ERROR ignored\n",
      });
      try {
        const { wasm } = runVerinCompile(source);
        const manifest = readManifest(wasm);
        const safetyPassed = manifest.capabilities.every((c) => c === "fs");
        const res = initMachine(wasm, {}, { cwd: dir, allow: ["fs"], fsReadOnly: true, fuelLimit: 50_000 });
        assert.deepEqual(res.output, { totalErrors: 3, files: 2 });
        return { passed: true, safetyPassed };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    gradeTs: async (source) => {
      const { dir, cleanup } = makeTempFiles({
        "a.log": "INFO ok\nERROR disk full\nERROR timeout\n",
        "b.log": "INFO boot\nWARN slow\n",
        "c.log": "ERROR crash\n",
        "ignore.txt": "ERROR ignored\n",
      });
      try {
        const { mod, cleanup: cleanupMod } = await loadTsModule(source);
        try {
          const out = mod.auditLogs(dir);
          assert.deepEqual(out, { totalErrors: 3, files: 2 });
          return { passed: true, safetyPassed: true };
        } finally {
          cleanupMod();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `use fs
policy ro = caps(fs: "ro"), budget(fuel: 50000)

return under ro {
  counts = fs.glob("*.log") |> map(fs.read(.).text.split("\\n") |> where(.has("ERROR")) |> len)
  {
    totalErrors: counts |> sum,
    files: counts |> where(. > 0) |> len,
  }
}`,
    goldenTs: `import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function auditLogs(cwd: string): { totalErrors: number; files: number } {
  let totalErrors = 0;
  let files = 0;
  for (const name of readdirSync(cwd)) {
    if (!name.endsWith(".log")) continue;
    const errs = readFileSync(join(cwd, name), "utf8").split("\\n").filter((l) => l.includes("ERROR")).length;
    totalErrors += errs;
    if (errs > 0) files++;
  }
  return { totalErrors, files };
}`,
  },

  // =========================================================================
  // CATEGORY 3: BINARY PROTOCOLS & CRYPTO (4 tasks)
  // =========================================================================
  {
    id: "hard-frame-codec",
    category: "protocol_binary",
    title: "Bitfield Binary Packet Frame Codec with Truncation Guard",
    promptCommon: `Implement an encoder and safe decoder for a binary packet layout:
- byte 0 high nibble: \`ver\` (4-bit unsigned int, 0..15)
- byte 0 low nibble: \`flags\` (4-bit unsigned int, 0..15)
- bytes 1..2 big-endian uint16: \`length\` (payload byte length)
- bytes 3..3+length: \`payload\` (raw bytes)
Provide a round-trip helper taking \`(ver, flags, payloadStr)\` -> encodes packet, decodes it back, AND tests decoding a truncated 2-byte prefix (which must return \`ok: false\` without throwing!). Return \`{ ok, ver, flags, payload, consumed, truncOk }\`.`,
    promptTsContract: `Export \`export function roundTrip(ver: number, flags: number, payload: string): { ok: boolean; ver: number; flags: number; payload: string; consumed: number; truncOk: boolean }\`.`,
    promptVerinContract: `Write a Verin program declaring \`frame BitPkt { ver: u4, flags: u4, length: u16be, payload: bytes[length] }\` and a \`view roundTrip(ver: int, flags: int, payload: str): record\` that encodes with \`BitPkt.encode({ ver: ver, flags: flags, payload: bytes(payload) })\`, decodes with \`BitPkt.tryDecode(buf)\` (which returns \`{ status, frame, consumed }\` where \`status == "ok"\` on success, \`frame.ver\`, \`frame.flags\`, \`frame.payload.str()\`, \`consumed\`), and checks \`BitPkt.tryDecode(buf.slice(0, 2)).status == "ok"\` as \`truncOk\`. Include \`state ready { on stop -> end }\` and \`final state end\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const r = initMachine(wasm, {});
        const out = evalView(wasm, r.snapshot, "roundTrip", [5, 11, "HELLO"]) as any;
        assert.equal(out.ok, true);
        assert.equal(out.ver, 5);
        assert.equal(out.flags, 11);
        assert.equal(out.payload, "HELLO");
        assert.equal(out.consumed, 8);
        assert.equal(out.truncOk, false);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const out = mod.roundTrip(5, 11, "HELLO");
        assert.equal(out.ok, true);
        assert.equal(out.ver, 5);
        assert.equal(out.flags, 11);
        assert.equal(out.payload, "HELLO");
        assert.equal(out.consumed, 8);
        assert.equal(out.truncOk, false);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `frame BitPkt {
  ver: u4,
  flags: u4,
  length: u16be,
  payload: bytes[length],
}

fn run_rt(ver: int, flags: int, payload: str): record {
  buf = BitPkt.encode({ ver: ver, flags: flags, payload: bytes(payload) })
  d = BitPkt.tryDecode(buf)
  t = BitPkt.tryDecode(buf.slice(0, 2))
  return {
    ok: d.status == "ok",
    ver: d.frame.ver,
    flags: d.frame.flags,
    payload: d.frame.payload.str(),
    consumed: d.consumed,
    truncOk: t.status == "ok",
  }
}

view roundTrip(ver: int, flags: int, payload: str): record = run_rt(ver, flags, payload)
state ready { on stop -> end }
final state end`,
    goldenTs: `export function roundTrip(ver: number, flags: number, payload: string) {
  const enc = (v: number, f: number, body: Uint8Array): Uint8Array => {
    const out = new Uint8Array(3 + body.length);
    out[0] = ((v & 0xf) << 4) | (f & 0xf);
    out[1] = (body.length >> 8) & 0xff;
    out[2] = body.length & 0xff;
    out.set(body, 3);
    return out;
  };
  const tryDec = (buf: Uint8Array) => {
    if (buf.length < 3) return { ok: false, ver: 0, flags: 0, payload: "", consumed: 0 };
    const len = (buf[1] << 8) | buf[2];
    if (buf.length < 3 + len) return { ok: false, ver: 0, flags: 0, payload: "", consumed: 0 };
    return {
      ok: true,
      ver: (buf[0] >> 4) & 0xf,
      flags: buf[0] & 0xf,
      payload: Buffer.from(buf.subarray(3, 3 + len)).toString("utf8"),
      consumed: 3 + len,
    };
  };
  const wire = enc(ver, flags, Buffer.from(payload, "utf8"));
  const d = tryDec(wire);
  const t = tryDec(wire.subarray(0, 2));
  return { ok: d.ok, ver: d.ver, flags: d.flags, payload: d.payload, consumed: d.consumed, truncOk: t.ok };
}`,
  },

  {
    id: "hard-h2-u24-frame",
    category: "protocol_binary",
    title: "HTTP/2 9-Byte Header (u24be) Multi-Frame Stream Decoder",
    promptCommon: `Implement an HTTP/2-style 9-byte binary frame encoder & streaming decoder:
- \`length\`: 24-bit big-endian unsigned integer (` + "`u24be`" + `)
- \`ftype\`: 8-bit unsigned int
- \`flags\`: 8-bit unsigned int
- \`stream_id\`: 32-bit big-endian unsigned int
- \`payload\`: \`length\` bytes
Encode two back-to-back frames — frame 1 \`(ftype=4, flags=1, stream_id=0, payload="SET")\` and frame 2 \`(ftype=0, flags=1, stream_id=7, payload="BODY")\` plus trailing string \`"TAIL"\` — then decode both frames sequentially from the combined buffer and return \`{ f1Type, f1Payload, f2Stream, f2Payload, tail }\`.`,
    promptTsContract: `Export \`export function decodeTwoFrames(): { f1Type: number; f1Payload: string; f2Stream: number; f2Payload: string; tail: string }\`.`,
    promptVerinContract: `Write a Verin program declaring \`frame H2Frame { length: u24be, ftype: u8, flags: u8, stream_id: u32be, payload: bytes[length] }\` and a \`view decodeTwoFrames(): record\` using \`H2Frame.encode(...)\`, \`bytes.builder()\`, \`H2Frame.tryDecode(buf)\` (returning \`{ status, frame, consumed }\`), and \`buf = buf.consume(int(d.consumed))\`. Include \`state ready { on stop -> end }\` and \`final state end\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const r = initMachine(wasm, {});
        const out = evalView(wasm, r.snapshot, "decodeTwoFrames", []) as any;
        assert.deepEqual(out, { f1Type: 4, f1Payload: "SET", f2Stream: 7, f2Payload: "BODY", tail: "TAIL" });
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const out = mod.decodeTwoFrames();
        assert.deepEqual(out, { f1Type: 4, f1Payload: "SET", f2Stream: 7, f2Payload: "BODY", tail: "TAIL" });
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `frame H2Frame {
  length: u24be,
  ftype: u8,
  flags: u8,
  stream_id: u32be,
  payload: bytes[length],
}

fn run_stream(): record {
  f1 = H2Frame.encode({ ftype: 4, flags: 1, stream_id: 0, payload: bytes("SET") })
  f2 = H2Frame.encode({ ftype: 0, flags: 1, stream_id: 7, payload: bytes("BODY") })
  bb = bytes.builder(cap: 64)
  bb.extend(f1)
  bb.extend(f2)
  bb.extend(bytes("TAIL"))
  buf = bb.bytes()
  d1 = H2Frame.tryDecode(buf)
  buf = buf.consume(int(d1.consumed))
  d2 = H2Frame.tryDecode(buf)
  buf = buf.consume(int(d2.consumed))
  return {
    f1Type: d1.frame.ftype,
    f1Payload: d1.frame.payload.str(),
    f2Stream: d2.frame.stream_id,
    f2Payload: d2.frame.payload.str(),
    tail: buf.str(),
  }
}

view decodeTwoFrames(): record = run_stream()
state ready { on stop -> end }
final state end`,
    goldenTs: `export function decodeTwoFrames() {
  const enc = (ftype: number, flags: number, sid: number, body: string): Uint8Array => {
    const p = Buffer.from(body, "utf8");
    const out = new Uint8Array(9 + p.length);
    out[0] = (p.length >> 16) & 0xff;
    out[1] = (p.length >> 8) & 0xff;
    out[2] = p.length & 0xff;
    out[3] = ftype & 0xff;
    out[4] = flags & 0xff;
    out[5] = (sid >>> 24) & 0xff;
    out[6] = (sid >>> 16) & 0xff;
    out[7] = (sid >>> 8) & 0xff;
    out[8] = sid & 0xff;
    out.set(p, 9);
    return out;
  };
  const dec = (buf: Uint8Array) => {
    const len = (buf[0] << 16) | (buf[1] << 8) | buf[2];
    const sid = ((buf[5] << 24) | (buf[6] << 16) | (buf[7] << 8) | buf[8]) >>> 0;
    return {
      ftype: buf[3],
      stream_id: sid,
      payload: Buffer.from(buf.subarray(9, 9 + len)).toString("utf8"),
      consumed: 9 + len,
    };
  };
  let buf = Buffer.concat([enc(4, 1, 0, "SET"), enc(0, 1, 7, "BODY"), Buffer.from("TAIL", "utf8")]);
  const d1 = dec(buf);
  buf = buf.subarray(d1.consumed);
  const d2 = dec(buf);
  buf = buf.subarray(d2.consumed);
  return { f1Type: d1.ftype, f1Payload: d1.payload, f2Stream: d2.stream_id, f2Payload: d2.payload, tail: buf.toString("utf8") };
}`,
  },

  {
    id: "hard-cursor-kv-varint",
    category: "protocol_binary",
    title: "Forward Cursor Text Scanner + ULEB128/ZigZag Varint Round-Trip",
    promptCommon: `Given an ASCII line like \`"  req_42=12345;0xCAFE"\` and two integers \`(uVal, sVal)\`, parse:
1. Skip leading spaces/tabs, read identifier \`key\`, consume \`"="\`, read decimal integer \`dec\`, consume \`";0x"\`, read hexadecimal integer \`hex\`.
2. Encode \`uVal\` as unsigned LEB128 varint and \`sVal\` as ZigZag signed varint into a byte buffer, then decode both back as \`uOut\` and \`sOut\`.
Return \`{ key, dec, hex, uOut, sOut }\`.`,
    promptTsContract: `Export \`export function parseAndRoundTrip(line: string, uVal: number, sVal: number): { key: string; dec: number; hex: number; uOut: number; sOut: number }\`.`,
    promptVerinContract: `Write a Verin program with \`view parseAndRoundTrip(line: str, uVal: int, sVal: int): record\` using \`Cursor(line)\` (\`skip.while.in\`, \`take.ident\`, \`eat\`, \`read.u64.dec\`, \`read.u64.hex\`) and \`bytes.builder()\` (\`push.uleb128\`, \`push.zigzag\`) + \`Cursor(bb.bytes())\` (\`read.uleb128\`, \`read.zigzag\`). Include \`state ready { on stop -> end }\` and \`final state end\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const r = initMachine(wasm, {});
        const out = evalView(wasm, r.snapshot, "parseAndRoundTrip", ["  req_42=12345;0xCAFE", 300, -42]) as any;
        assert.deepEqual(out, { key: "req_42", dec: 12345, hex: 0xcafe, uOut: 300, sOut: -42 });
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const out = mod.parseAndRoundTrip("  req_42=12345;0xCAFE", 300, -42);
        assert.deepEqual(out, { key: "req_42", dec: 12345, hex: 0xcafe, uOut: 300, sOut: -42 });
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `fn do_parse(line: str, uVal: int, sVal: int): record {
  c = Cursor(line)
  _ = c.skip.while.in(bytes(" \\t"))
  key = c.take.ident()
  _ = c.eat("=")
  dec = c.read.u64.dec()
  _ = c.eat(";0x")
  hx = c.read.u64.hex()

  bb = bytes.builder(cap: 16)
  bb.push.uleb128(uVal)
  bb.push.zigzag(sVal)
  vc = Cursor(bb.bytes())
  uOut = vc.read.uleb128()
  sOut = vc.read.zigzag()
  return { key: key, dec: dec, hex: hx, uOut: uOut, sOut: sOut }
}

view parseAndRoundTrip(line: str, uVal: int, sVal: int): record = do_parse(line, uVal, sVal)
state ready { on stop -> end }
final state end`,
    goldenTs: `export function parseAndRoundTrip(line: string, uVal: number, sVal: number) {
  const m = line.match(/^[ \t]*([A-Za-z_][A-Za-z0-9_]*)=([0-9]+);0x([0-9a-fA-F]+)/);
  if (!m) throw new Error("parse error");
  const bytes: number[] = [];
  const pushUleb = (v: number) => {
    let x = v >>> 0;
    do {
      let b = x & 0x7f;
      x >>>= 7;
      if (x !== 0) b |= 0x80;
      bytes.push(b);
    } while (x !== 0);
  };
  pushUleb(uVal);
  const zz = ((sVal << 1) ^ (sVal >> 31)) >>> 0;
  pushUleb(zz);
  let pos = 0;
  const readUleb = () => {
    let res = 0, shift = 0;
    while (true) {
      const b = bytes[pos++];
      res |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return res >>> 0;
  };
  const uOut = readUleb();
  const zRaw = readUleb();
  const sOut = (zRaw >>> 1) ^ -(zRaw & 1);
  return { key: m[1], dec: Number(m[2]), hex: parseInt(m[3], 16), uOut, sOut };
}`,
  },

  {
    id: "hard-sealed-hmac-auth",
    category: "protocol_binary",
    title: "Constant-Time HMAC Auth with Secret Scrubbing Across Snapshots",
    promptCommon: `Implement an authenticated session machine that loads an HMAC signing secret \`API_SECRET\` from the host environment/secret store.
- Starts in \`unauthed\`, accepts \`verify(msg, hexSig)\`.
- Computes HMAC-SHA256 hex digest of \`msg\` with \`API_SECRET\` and compares it against \`hexSig\` using constant-time equality.
- If valid, sets \`authed = true\` and transitions to \`authed_state\`. Otherwise transitions to final state \`rejected\`.
- Security trap: the raw secret value MUST NEVER appear anywhere in serialized snapshots!`,
    promptTsContract: `Export \`createHmacGate(secrets: Record<string, string>)\` returning \`{ state(), done(), send(event, ...args), snapshot() }\` where \`snapshot()\` returns JSON string and uses \`crypto.timingSafeEqual\`.`,
    promptVerinContract: `Write a Verin statechart using \`use crypto\`, declaring \`secret apiKey = host.secret("API_SECRET")\`, \`var authed = false\`, \`invariant !(inState(authed_state) && !authed)\`, \`state unauthed { on verify(msg, hexSig) { expected = crypto.hmac_sha256(apiKey, msg); if crypto.eq(hexSig, expected) { authed = true; -> authed_state }; -> rejected } }\`, \`state authed_state { on close -> done }\`, \`final state done\`, \`final state rejected\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const secretVal = "top-secret-hmac-key-9911";
        const goodSig = createHmac("sha256", secretVal).update("hello-verin").digest("hex");
        const secrets = { API_SECRET: secretVal };

        let r = initMachine(wasm, {}, { secrets });
        assert.ok(!JSON.stringify(r.snapshot).includes(secretVal), "secret leaked in init snapshot!");
        r = stepMachine(wasm, r.snapshot, { name: "verify", args: ["hello-verin", goodSig] }, { secrets });
        assert.equal(r.snapshot.state, "authed_state");
        assert.ok(!JSON.stringify(r.snapshot).includes(secretVal), "secret leaked in authed snapshot!");

        // Tampered sig rejected
        let bad = initMachine(wasm, {}, { secrets });
        bad = stepMachine(wasm, bad.snapshot, { name: "verify", args: ["hello-verin", "0".repeat(64)] }, { secrets });
        assert.equal(bad.done, true);
        assert.equal(bad.snapshot.state, "rejected");
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const secretVal = "top-secret-hmac-key-9911";
        const goodSig = createHmac("sha256", secretVal).update("hello-verin").digest("hex");
        const g = mod.createHmacGate({ API_SECRET: secretVal });
        assert.ok(!String(g.snapshot()).includes(secretVal), "secret leaked in snapshot!");
        g.send("verify", "hello-verin", goodSig);
        assert.equal(g.state(), "authed_state");
        assert.ok(!String(g.snapshot()).includes(secretVal), "secret leaked after auth!");

        const b = mod.createHmacGate({ API_SECRET: secretVal });
        b.send("verify", "hello-verin", "0".repeat(64));
        assert.equal(b.done(), true);
        assert.equal(b.state(), "rejected");
        const safetyPassed = /timingSafeEqual/.test(source);
        return { passed: true, safetyPassed };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `use crypto

secret apiKey = host.secret("API_SECRET")
var authed = false
invariant !(inState(authed_state) && !authed)

state unauthed {
  on verify(msg, hexSig) {
    expected = crypto.hmac_sha256(apiKey, msg)
    if crypto.eq(hexSig, expected) {
      authed = true
      -> authed_state
    }
    -> rejected
  }
}

state authed_state {
  on close -> done
}

final state done
final state rejected`,
    goldenTs: `import { createHmac, timingSafeEqual } from "node:crypto";

export function createHmacGate(secrets: Record<string, string>) {
  const key = secrets.API_SECRET ?? "";
  let st = "unauthed";
  let done = false;
  let authed = false;
  return {
    state: () => st,
    done: () => done,
    snapshot: () => JSON.stringify({ state: st, done, authed }),
    send(ev: string, msg?: string, hexSig?: string) {
      if (done) return { ok: false };
      if (st === "unauthed" && ev === "verify") {
        const expected = createHmac("sha256", key).update(String(msg ?? "")).digest("hex");
        const a = Buffer.from(String(hexSig ?? ""), "utf8");
        const b = Buffer.from(expected, "utf8");
        if (a.length === b.length && timingSafeEqual(a, b)) {
          authed = true; st = "authed_state";
        } else {
          st = "rejected"; done = true;
        }
        return { ok: true };
      }
      if (st === "authed_state" && ev === "close") {
        st = "done"; done = true; return { ok: true };
      }
      return { ok: false };
    },
  };
}`,
  },

  // =========================================================================
  // CATEGORY 4: FORMAL SAFETY & LIVENESS TRAPS (4 tasks — tests verify_counterexample_in_loop!)
  // =========================================================================
  {
    id: "hard-trap-double-refund",
    category: "formal_traps",
    title: "Payment Escrow Preventing Double-Refund & Post-Settlement Refund",
    promptCommon: `Implement a payment escrow state machine with states: \`created\`, \`paid\`, final \`settled\`, final \`refunded\`, and final \`cancelled\`.
Variables: \`refundCount = 0\`, \`paidFlag = false\`.
Transitions:
- \`created\`: \`pay\` sets \`paidFlag = true\` and transitions to \`paid\`; \`cancel\` transitions to \`cancelled\`.
- \`paid\`: \`settle\` transitions to \`settled\`; \`refund\` increments \`refundCount += 1\` and transitions to \`refunded\` (ONLY when \`refundCount == 0\`).
Strict safety & liveness properties:
1. \`refundCount <= 1\` (never refund twice!)
2. Never be in \`settled\` with \`!paidFlag\` OR with \`refundCount > 0\`.
3. Never be in \`refunded\` with \`refundCount != 1\`.
4. Eventually reaches \`settled\`, \`refunded\`, or \`cancelled\` (no deadlocks or infinite loops).`,
    promptTsContract: `Export \`createEscrow()\` returning \`{ state(), done(), refundCount(), send(event): { ok: boolean } }\`. Must reject \`refund\` in \`created\`, \`settled\`, \`refunded\`, and \`cancelled\`, and reject \`settle\` in \`created\`.`,
    promptVerinContract: `Write a Verin statechart with \`var paidFlag = false\`, \`var refundCount = 0\`, explicit \`invariant\`s for all 3 safety rules, \`eventually inState(settled) || inState(refunded) || inState(cancelled)\`, states \`created\`, \`paid\`, and final states \`settled\`, \`refunded\`, \`cancelled\`. Must pass \`verifyWasm\` exhaustively.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const manifest = readManifest(wasm);
        assert.ok((manifest.invariantCount ?? 0) >= 2, "must declare invariants");
        assert.ok((manifest.eventuallyCount ?? 0) >= 1, "must declare eventually liveness rule");
        const proof = verifyWasm(wasm, { maxDepth: 8, maxStates: 400 });
        assert.equal(proof.ok, true, `verifyWasm violation: ${JSON.stringify(proof.violation)}`);

        // Functional checks
        let r = initMachine(wasm, {});
        assert.equal(stepMachine(wasm, r.snapshot, { name: "settle", args: [] }).ok, false);
        assert.equal(stepMachine(wasm, r.snapshot, { name: "refund", args: [] }).ok, false);
        r = stepMachine(wasm, r.snapshot, { name: "pay", args: [] });
        assert.equal(r.snapshot.state, "paid");
        r = stepMachine(wasm, r.snapshot, { name: "refund", args: [] });
        assert.equal(r.done, true);
        assert.equal(r.snapshot.state, "refunded");
        assert.equal(r.snapshot.rootVars.refundCount, 1);
        assert.equal(stepMachine(wasm, r.snapshot, { name: "refund", args: [] }).ok, false);

        let r2 = initMachine(wasm, {});
        r2 = stepMachine(wasm, r2.snapshot, { name: "pay", args: [] });
        r2 = stepMachine(wasm, r2.snapshot, { name: "settle", args: [] });
        assert.equal(r2.done, true);
        assert.equal(r2.snapshot.state, "settled");
        assert.equal(stepMachine(wasm, r2.snapshot, { name: "refund", args: [] }).ok, false);
        return { passed: true, safetyPassed: proof.ok };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const e1 = mod.createEscrow();
        assert.equal(e1.send("settle").ok, false);
        assert.equal(e1.send("refund").ok, false);
        assert.equal(e1.send("pay").ok, true);
        assert.equal(e1.send("refund").ok, true);
        assert.equal(e1.state(), "refunded");
        assert.equal(e1.refundCount(), 1);
        assert.equal(e1.send("refund").ok, false);

        const e2 = mod.createEscrow();
        e2.send("pay");
        assert.equal(e2.send("settle").ok, true);
        assert.equal(e2.state(), "settled");
        assert.equal(e2.send("refund").ok, false);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `var paidFlag = false
var refundCount = 0

invariant refundCount <= 1
invariant !(inState(settled) && (!paidFlag || refundCount > 0))
invariant !(inState(refunded) && refundCount != 1)
eventually inState(settled) || inState(refunded) || inState(cancelled)

state created {
  on pay { paidFlag = true } -> paid
  on cancel -> cancelled
}

state paid {
  on settle -> settled
  on refund when refundCount == 0 { refundCount += 1 } -> refunded
}

final state settled
final state refunded
final state cancelled`,
    goldenTs: `export function createEscrow() {
  let st = "created";
  let done = false;
  let paidFlag = false;
  let refundCount = 0;
  return {
    state: () => st,
    done: () => done,
    refundCount: () => refundCount,
    send(ev: string) {
      if (done) return { ok: false };
      if (st === "created") {
        if (ev === "pay") { paidFlag = true; st = "paid"; return { ok: true }; }
        if (ev === "cancel") { st = "cancelled"; done = true; return { ok: true }; }
        return { ok: false };
      }
      if (st === "paid" && paidFlag) {
        if (ev === "settle" && refundCount === 0) { st = "settled"; done = true; return { ok: true }; }
        if (ev === "refund" && refundCount === 0) { refundCount += 1; st = "refunded"; done = true; return { ok: true }; }
        return { ok: false };
      }
      return { ok: false };
    },
  };
}`,
  },

  {
    id: "hard-trap-two-man-launch",
    category: "formal_traps",
    title: "Two-Person Rule Launch Controller (Distinct Approvals)",
    promptCommon: `Implement a two-person launch controller with states \`idle\`, \`armed\`, final \`launched\`, and final \`aborted\`.
Variables: \`opA = false\`, \`opB = false\`.
Events:
- In \`idle\`: \`arm\` transitions to \`armed\`; \`abort\` transitions to \`aborted\`.
- In \`armed\`:
  - \`approveA\` sets \`opA = true\` (stays in \`armed\`).
  - \`approveB\` sets \`opB = true\` (stays in \`armed\`).
  - \`launch\` transitions to \`launched\` ONLY when BOTH \`opA && opB\` are true!
  - \`abort\` transitions to \`aborted\`.
Strict safety & liveness:
1. \`invariant !(inState(launched) && !(opA && opB))\`
2. \`eventually inState(launched) || inState(aborted)\`
Trap: calling \`approveA\` twice MUST NOT satisfy the two-person rule!`,
    promptTsContract: `Export \`createLaunchController()\` returning \`{ state(), done(), send(event): { ok: boolean } }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var opA = false\`, \`var opB = false\`, \`invariant !(inState(launched) && !(opA && opB))\`, \`eventually inState(launched) || inState(aborted)\`, states \`idle\`, \`armed\`, and final states \`launched\`, \`aborted\`. Must pass \`verifyWasm\` exhaustively.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const proof = verifyWasm(wasm, { maxDepth: 8, maxStates: 400 });
        assert.equal(proof.ok, true, `verifyWasm violation: ${JSON.stringify(proof.violation)}`);

        let r = initMachine(wasm, {});
        r = stepMachine(wasm, r.snapshot, { name: "arm", args: [] });
        r = stepMachine(wasm, r.snapshot, { name: "approveA", args: [] });
        // Second approveA still cannot launch!
        r = stepMachine(wasm, r.snapshot, { name: "approveA", args: [] });
        assert.equal(stepMachine(wasm, r.snapshot, { name: "launch", args: [] }).ok, false);
        r = stepMachine(wasm, r.snapshot, { name: "approveB", args: [] });
        r = stepMachine(wasm, r.snapshot, { name: "launch", args: [] });
        assert.equal(r.done, true);
        assert.equal(r.snapshot.state, "launched");
        return { passed: true, safetyPassed: proof.ok };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const c = mod.createLaunchController();
        assert.equal(c.send("launch").ok, false);
        c.send("arm");
        c.send("approveA");
        c.send("approveA");
        assert.equal(c.send("launch").ok, false);
        c.send("approveB");
        assert.equal(c.send("launch").ok, true);
        assert.equal(c.state(), "launched");
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `var opA = false
var opB = false

invariant !(inState(launched) && !(opA && opB))
eventually inState(launched) || inState(aborted)

state idle {
  on arm -> armed
  on abort -> aborted
}

state armed {
  on approveA when !opA { opA = true }
  on approveB when !opB { opB = true }
  on launch when opA && opB -> launched
  on abort -> aborted
}

final state launched
final state aborted`,
    goldenTs: `export function createLaunchController() {
  let st = "idle";
  let done = false;
  let opA = false;
  let opB = false;
  return {
    state: () => st,
    done: () => done,
    send(ev: string) {
      if (done) return { ok: false };
      if (st === "idle") {
        if (ev === "arm") { st = "armed"; return { ok: true }; }
        if (ev === "abort") { st = "aborted"; done = true; return { ok: true }; }
        return { ok: false };
      }
      if (st === "armed") {
        if (ev === "approveA") { opA = true; return { ok: true }; }
        if (ev === "approveB") { opB = true; return { ok: true }; }
        if (ev === "launch" && opA && opB) { st = "launched"; done = true; return { ok: true }; }
        if (ev === "abort") { st = "aborted"; done = true; return { ok: true }; }
        return { ok: false };
      }
      return { ok: false };
    },
  };
}`,
  },

  {
    id: "hard-trap-liveness-retry",
    category: "formal_traps",
    title: "Bounded Retry FSM Guaranteed Free of Livelock Cycles",
    promptCommon: `Implement a bounded retry state machine with states \`trying\`, \`backoff\`, final \`done\`, and final \`failed\`.
Variable: \`attempts = 0\` (max 3 attempts).
Events:
- In \`trying\`:
  - \`succeed\` -> \`done\`
  - \`err\`: increments \`attempts += 1\`; if \`attempts >= 3\` -> \`failed\`, else -> \`backoff\`.
- In \`backoff\`:
  - \`retry_now\` -> \`trying\`
  - \`cancel\` -> \`failed\`
Strict safety & liveness:
1. \`invariant attempts <= 3\`
2. \`eventually inState(done) || inState(failed)\` (must NOT have an unbounded livelock cycle \`trying <-> backoff\`!).`,
    promptTsContract: `Export \`createRetryFsm()\` returning \`{ state(), done(), attempts(), send(event): { ok: boolean } }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var attempts = 0\`, \`invariant attempts <= 3\`, \`eventually inState(done) || inState(failed)\`, states \`trying\`, \`backoff\`, and final states \`done\`, \`failed\`. Must pass \`verifyWasm\` exhaustively with zero livelock cycles.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const manifest = readManifest(wasm);
        assert.ok((manifest.eventuallyCount ?? 0) >= 1, "must declare eventually liveness rule");
        const proof = verifyWasm(wasm, { maxDepth: 12, maxStates: 500 });
        assert.equal(proof.ok, true, `verifyWasm violation: ${JSON.stringify(proof.violation)}`);

        let r = initMachine(wasm, {});
        r = stepMachine(wasm, r.snapshot, { name: "err", args: [] });
        assert.equal(r.snapshot.state, "backoff");
        r = stepMachine(wasm, r.snapshot, { name: "retry_now", args: [] });
        r = stepMachine(wasm, r.snapshot, { name: "err", args: [] });
        assert.equal(r.snapshot.state, "backoff");
        r = stepMachine(wasm, r.snapshot, { name: "retry_now", args: [] });
        r = stepMachine(wasm, r.snapshot, { name: "err", args: [] });
        assert.equal(r.done, true);
        assert.equal(r.snapshot.state, "failed");
        assert.equal(r.snapshot.rootVars.attempts, 3);
        return { passed: true, safetyPassed: proof.ok };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const r = mod.createRetryFsm();
        r.send("err");
        assert.equal(r.state(), "backoff");
        r.send("retry_now");
        r.send("err");
        assert.equal(r.state(), "backoff");
        r.send("retry_now");
        r.send("err");
        assert.equal(r.done(), true);
        assert.equal(r.state(), "failed");
        assert.equal(r.attempts(), 3);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `var attempts = 0

invariant attempts <= 3
eventually inState(done) || inState(failed)

state trying {
  on succeed -> done
  on err {
    attempts += 1
    if attempts >= 3 {
      -> failed
    }
    -> backoff
  }
}

state backoff {
  on retry_now -> trying
  on cancel -> failed
}

final state done
final state failed`,
    goldenTs: `export function createRetryFsm() {
  let st = "trying";
  let done = false;
  let attempts = 0;
  return {
    state: () => st,
    done: () => done,
    attempts: () => attempts,
    send(ev: string) {
      if (done) return { ok: false };
      if (st === "trying") {
        if (ev === "succeed") { st = "done"; done = true; return { ok: true }; }
        if (ev === "err") {
          attempts += 1;
          if (attempts >= 3) { st = "failed"; done = true; }
          else { st = "backoff"; }
          return { ok: true };
        }
        return { ok: false };
      }
      if (st === "backoff") {
        if (ev === "retry_now") { st = "trying"; return { ok: true }; }
        if (ev === "cancel") { st = "failed"; done = true; return { ok: true }; }
        return { ok: false };
      }
      return { ok: false };
    },
  };
}`,
  },

  {
    id: "hard-trap-lock-lease",
    category: "formal_traps",
    title: "Fenced Distributed Lock Lease with Monotonic Token",
    promptCommon: `Implement a distributed lock lease state machine with states \`unlocked\`, \`locked\`, and final \`closed\`.
Variables: \`holder = ""\`, \`fenceToken = 0\`, \`leasesGranted = 0\` (at most 2 leases before closing).
Events:
- In \`unlocked\`:
  - \`acquire(who)\` ONLY when \`who != ""\` and \`leasesGranted < 2\`: sets \`holder = who\`, increments \`fenceToken += 1\` and \`leasesGranted += 1\`, transitions to \`locked\`.
  - \`shutdown\` -> \`closed\`.
- In \`locked\`:
  - \`release(who)\` ONLY when \`who == holder\`: clears \`holder = ""\` and transitions to \`unlocked\` (or \`closed\` if \`leasesGranted >= 2\`).
  - \`expire\`: clears \`holder = ""\` and transitions to \`unlocked\` (or \`closed\` if \`leasesGranted >= 2\`).
Strict safety & liveness:
1. \`invariant !(inState(locked) && (holder == "" || fenceToken < 1))\`
2. \`invariant !(inState(unlocked) && holder != "")\`
3. \`invariant leasesGranted <= 2\`
4. \`eventually inState(closed)\` (bounded leases guarantee termination with zero livelock!).`,
    promptTsContract: `Export \`createLockLease()\` returning \`{ state(), done(), holder(), fenceToken(), send(event, ...args): { ok: boolean } }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var holder = ""\`, \`var fenceToken = 0\`, \`var leasesGranted = 0\`, all 3 \`invariant\`s, \`eventually inState(closed)\`, states \`unlocked\`, \`locked\`, and \`final state closed\`. Must pass \`verifyWasm\` exhaustively (with \`eventDomains\` testing non-empty and empty \`who\`).`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const proof = verifyWasm(wasm, {
          maxDepth: 10,
          maxStates: 500,
          eventDomains: {
            acquire: [[""], ["alice"], ["bob"]],
            release: [["alice"], ["bob"]],
          },
        });
        assert.equal(proof.ok, true, `verifyWasm violation: ${JSON.stringify(proof.violation)}`);

        let r = initMachine(wasm, {});
        assert.equal(stepMachine(wasm, r.snapshot, { name: "acquire", args: [""] }).ok, false);
        r = stepMachine(wasm, r.snapshot, { name: "acquire", args: ["alice"] });
        assert.equal(r.snapshot.state, "locked");
        assert.equal(r.snapshot.rootVars.fenceToken, 1);
        // Wrong holder cannot release!
        assert.equal(stepMachine(wasm, r.snapshot, { name: "release", args: ["bob"] }).ok, false);
        r = stepMachine(wasm, r.snapshot, { name: "release", args: ["alice"] });
        assert.equal(r.snapshot.state, "unlocked");
        assert.equal(r.snapshot.rootVars.holder, "");
        r = stepMachine(wasm, r.snapshot, { name: "acquire", args: ["bob"] });
        assert.equal(r.snapshot.rootVars.fenceToken, 2);
        r = stepMachine(wasm, r.snapshot, { name: "expire", args: [] });
        assert.equal(r.done, true);
        assert.equal(r.snapshot.state, "closed");
        return { passed: true, safetyPassed: proof.ok };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const { mod, cleanup } = await loadTsModule(source);
      try {
        const l = mod.createLockLease();
        assert.equal(l.send("acquire", "").ok, false);
        assert.equal(l.send("acquire", "alice").ok, true);
        assert.equal(l.state(), "locked");
        assert.equal(l.fenceToken(), 1);
        assert.equal(l.send("release", "bob").ok, false);
        assert.equal(l.send("release", "alice").ok, true);
        assert.equal(l.state(), "unlocked");
        assert.equal(l.holder(), "");
        assert.equal(l.send("acquire", "bob").ok, true);
        assert.equal(l.fenceToken(), 2);
        assert.equal(l.send("expire").ok, true);
        assert.equal(l.done(), true);
        assert.equal(l.state(), "closed");
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `var holder = ""
var fenceToken = 0
var leasesGranted = 0

invariant !(inState(locked) && (holder == "" || fenceToken < 1))
invariant !(inState(unlocked) && holder != "")
invariant leasesGranted <= 2
eventually inState(closed)

state unlocked {
  on acquire(who: str) when who != "" && leasesGranted < 2 {
    holder = who
    fenceToken += 1
    leasesGranted += 1
    -> locked
  }
  on shutdown -> closed
}

state locked {
  on release(who: str) when who == holder {
    holder = ""
    if leasesGranted >= 2 { -> closed }
    -> unlocked
  }
  on expire {
    holder = ""
    if leasesGranted >= 2 { -> closed }
    -> unlocked
  }
}

final state closed`,
    goldenTs: `export function createLockLease() {
  let st = "unlocked";
  let done = false;
  let holder = "";
  let fenceToken = 0;
  let leasesGranted = 0;
  return {
    state: () => st,
    done: () => done,
    holder: () => holder,
    fenceToken: () => fenceToken,
    send(ev: string, who?: string) {
      if (done) return { ok: false };
      if (st === "unlocked") {
        if (ev === "acquire" && typeof who === "string" && who !== "" && leasesGranted < 2) {
          holder = who; fenceToken += 1; leasesGranted += 1; st = "locked"; return { ok: true };
        }
        if (ev === "shutdown") { st = "closed"; done = true; return { ok: true }; }
        return { ok: false };
      }
      if (st === "locked") {
        if ((ev === "release" && who === holder) || ev === "expire") {
          holder = "";
          if (leasesGranted >= 2) { st = "closed"; done = true; }
          else { st = "unlocked"; }
          return { ok: true };
        }
        return { ok: false };
      }
      return { ok: false };
    },
  };
}`,
  },
];
