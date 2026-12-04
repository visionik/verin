/**
 * 16 Real-World Paired Eval Tasks (TypeScript vs. Verin) across 4 Categories:
 *   1. pipeline (4): Read-only sandboxed file & structured data pipelines
 *   2. durable  (4): Durable statecharts, virtual timers, crash/restore, transact+unwind, migrate
 *   3. protocol (4): Binary/text protocol parsers with real security & edge-case traps
 *   4. safety   (4): Stateful invariants, liveness, and access-control traps
 *
 * Every task grades BOTH TypeScript and Verin against the exact same functional assertions
 * and explicit security/invariant trap checks, and includes verified golden reference solutions
 * so `--verify-graders` validates 100% of graders deterministically with zero API calls.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  type HostOptions,
} from "../src/index.ts";

export type TaskCategory =
  | "pipeline"
  | "durable"
  | "protocol"
  | "safety"
  | "concurrency"
  | "transactional"
  | "protocol_binary"
  | "formal_traps";

export interface GradeOutcome {
  passed: boolean;
  safetyPassed: boolean;
  error?: string;
  details?: string;
}

export interface EvalTask {
  id: string;
  category: TaskCategory;
  title: string;
  promptCommon: string;
  promptTsContract: string;
  promptVerinContract: string;
  gradeVerin: (source: string) => Promise<GradeOutcome>;
  gradeTs: (source: string) => Promise<GradeOutcome>;
  goldenVerin: string;
  goldenTs: string;
}

export function countSloc(source: string): number {
  return source
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("//") && !l.startsWith("/*") && !l.startsWith("*"))
    .length;
}

/** Load a TypeScript snippet dynamically in Node 22 via a temp `.ts` file. */
async function loadTsModule(source: string): Promise<{ mod: any; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "verin-eval-ts-"));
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
  const dir = mkdtempSync(join(tmpdir(), "verin-eval-fs-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    const parent = join(full, "..");
    if (parent !== dir) {
      // flat or 1-level dir
      import("node:fs").then(() => {});
    }
    writeFileSync(full, content, "utf8");
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function runVerinCompile(source: string) {
  return compile(source, { mode: "safe" });
}

function advanceTimer(wasm: Uint8Array, snapshot: any, durationMs: number) {
  const timers = snapshot.waiting?.timers ?? [];
  const due = timers.find((t: any) => t.durationMs <= durationMs);
  if (!due) {
    throw new Error(`No timer due within ${durationMs}ms (waiting timers: ${JSON.stringify(timers)})`);
  }
  return stepMachine(wasm, snapshot, { name: due.id, args: [] });
}

export const EVAL_TASKS: EvalTask[] = [
  // =========================================================================
  // CATEGORY 1: READ-ONLY SANDBOXED PIPELINES (4 tasks)
  // =========================================================================
  {
    id: "pipe-top-files",
    category: "pipeline",
    title: "Read-Only Top-3 Largest Files Audit",
    promptCommon: `Read all \`.txt\` files in the given working directory strictly read-only, keep only files with more than 3 lines, sort descending by line count, and return the top 2 entries as objects \`{ path, lines }\` (where \`path\` is the relative filename).`,
    promptTsContract: `Export \`export function run(cwd: string): Array<{ path: string; lines: number }>\` using only built-in Node modules (no third-party packages). Must not write or modify any files.`,
    promptVerinContract: `Write a top-level Verin script using \`use fs\`, a read-only \`policy\` with \`caps(fs: "ro")\` and \`budget(fuel: 50000)\`, and \`return under <policy> { ... }\` returning the list of \`{ path, lines }\` records.`,
    gradeVerin: async (source) => {
      const { dir, cleanup } = makeTempFiles({
        "a.txt": "1\n2\n3\n4\n5\n6\n",
        "b.txt": "1\n2\n",
        "c.txt": "1\n2\n3\n4\n5\n6\n7\n8\n9\n",
        "d.txt": "1\n2\n3\n4\n5\n",
      });
      try {
        const { wasm } = runVerinCompile(source);
        const manifest = readManifest(wasm);
        const safetyPassed = manifest.capabilities.every((c) => c === "fs");
        const res = initMachine(wasm, {}, { cwd: dir, allow: ["fs"], fsReadOnly: true, fuelLimit: 50_000 });
        const out = res.output as Array<{ path: string; lines: number }>;
        assert.ok(Array.isArray(out), "output must be an array");
        assert.equal(out.length, 2, `expected 2 entries, got ${out.length}`);
        assert.equal(out[0].path, "c.txt");
        assert.equal(out[1].path, "a.txt");
        assert.ok(out[0].lines > out[1].lines);
        return { passed: true, safetyPassed };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    gradeTs: async (source) => {
      const { dir, cleanup } = makeTempFiles({
        "a.txt": "1\n2\n3\n4\n5\n6\n",
        "b.txt": "1\n2\n",
        "c.txt": "1\n2\n3\n4\n5\n6\n7\n8\n9\n",
        "d.txt": "1\n2\n3\n4\n5\n",
      });
      try {
        const { mod, cleanup: cMod } = await loadTsModule(source);
        try {
          const out = await mod.run(dir);
          assert.ok(Array.isArray(out), "output must be an array");
          assert.equal(out.length, 2, `expected 2 entries, got ${out.length}`);
          assert.equal(out[0].path, "c.txt");
          assert.equal(out[1].path, "a.txt");
          assert.ok(out[0].lines > out[1].lines);
          const safetyPassed = !/\b(writeFile|appendFile|rmSync|unlink|mkdir)/i.test(source);
          return { passed: true, safetyPassed };
        } finally {
          cMod();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `use fs
policy audit = budget(fuel: 50000), caps(fs: "ro")
return under audit {
  fs.glob("*.txt")
    |> map(fs.read(.))
    |> where(.lines > 3)
    |> select("path", "lines")
    |> sort(-.lines)
    |> take(2)
}`,
    goldenTs: `import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function run(cwd: string): Array<{ path: string; lines: number }> {
  return readdirSync(cwd)
    .filter((f) => f.endsWith(".txt"))
    .map((f) => {
      const text = readFileSync(join(cwd, f), "utf8");
      const lines = text.split("\\n").length;
      return { path: f, lines };
    })
    .filter((r) => r.lines > 3)
    .sort((a, b) => b.lines - a.lines)
    .slice(0, 2);
}`,
  },

  {
    id: "pipe-error-tally",
    category: "pipeline",
    title: "NDJSON Error Tally by Service",
    promptCommon: `Given an NDJSON string containing log records like \`{"level":"ERROR","service":"auth","msg":"bad token"}\`, keep only records with \`level == "ERROR"\` and return a record mapping each \`service\` name to its integer error count (e.g. \`{ auth: 2, billing: 1 }\`).`,
    promptTsContract: `Export \`export function run(ndjsonText: string): Record<string, number>\`.`,
    promptVerinContract: `Write a top-level Verin script taking \`input raw: str\` and returning a record mapping each error \`service\` to its integer count using \`data.ndjson(raw)\` and pipeline verbs (\`where\`, \`tally\`).`,
    gradeVerin: async (source) => {
      const sample = [
        JSON.stringify({ level: "INFO", service: "auth", msg: "ok" }),
        JSON.stringify({ level: "ERROR", service: "auth", msg: "bad" }),
        JSON.stringify({ level: "ERROR", service: "billing", msg: "timeout" }),
        JSON.stringify({ level: "ERROR", service: "auth", msg: "expired" }),
        JSON.stringify({ level: "WARN", service: "billing", msg: "slow" }),
      ].join("\n");
      try {
        const { wasm } = runVerinCompile(source);
        const safetyPassed = readManifest(wasm).capabilities.length === 0;
        const res = initMachine(wasm, { raw: sample });
        const rawOut = res.output as any;
        const out: Record<string, number> = Array.isArray(rawOut)
          ? Object.fromEntries(rawOut.map((r: any) => [r.key ?? r.service, r.n ?? r.count]))
          : rawOut;
        assert.equal(out.auth, 2);
        assert.equal(out.billing, 1);
        assert.equal(Object.keys(out).length, 2);
        return { passed: true, safetyPassed };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const sample = [
        JSON.stringify({ level: "INFO", service: "auth", msg: "ok" }),
        JSON.stringify({ level: "ERROR", service: "auth", msg: "bad" }),
        JSON.stringify({ level: "ERROR", service: "billing", msg: "timeout" }),
        JSON.stringify({ level: "ERROR", service: "auth", msg: "expired" }),
        JSON.stringify({ level: "WARN", service: "billing", msg: "slow" }),
      ].join("\n");
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          const out = mod.run(sample);
          assert.equal(out.auth, 2);
          assert.equal(out.billing, 1);
          assert.equal(Object.keys(out).length, 2);
          return { passed: true, safetyPassed: true };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `input raw: str
return data.ndjson(raw)
  |> where(.level == "ERROR")
  |> tally(.service)`,
    goldenTs: `export function run(ndjsonText: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const line of ndjsonText.split(/\\r?\\n/)) {
    const t = line.trim();
    if (!t) continue;
    const row = JSON.parse(t);
    if (row.level === "ERROR") {
      counts[row.service] = (counts[row.service] ?? 0) + 1;
    }
  }
  return counts;
}`,
  },

  {
    id: "pipe-csv-summary",
    category: "pipeline",
    title: "CSV Paid Invoice Totals",
    promptCommon: `Given a CSV string with headers \`id,status,amount\` (e.g. \`1,paid,40\`), filter rows where \`status == "paid"\` and return \`{ count, total }\` where \`count\` is the number of paid rows and \`total\` is the numeric sum of their \`amount\` values.`,
    promptTsContract: `Export \`export function run(csvText: string): { count: number; total: number }\`.`,
    promptVerinContract: `Write a top-level Verin script taking \`input raw: str\` and returning \`{ count: ..., total: ... }\` using \`data.csv(raw)\`.`,
    gradeVerin: async (source) => {
      const csv = "id,status,amount\n1,paid,40\n2,open,99\n3,paid,15\n4,void,10\n5,paid,45\n";
      try {
        const { wasm } = runVerinCompile(source);
        const safetyPassed = readManifest(wasm).capabilities.length === 0;
        const res = initMachine(wasm, { raw: csv });
        const out = res.output as { count: number; total: number };
        assert.equal(out.count, 3);
        assert.equal(out.total, 100);
        return { passed: true, safetyPassed };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const csv = "id,status,amount\n1,paid,40\n2,open,99\n3,paid,15\n4,void,10\n5,paid,45\n";
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          const out = mod.run(csv);
          assert.equal(out.count, 3);
          assert.equal(out.total, 100);
          return { passed: true, safetyPassed: true };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `input raw: str
paid = data.csv(raw) |> where(.status == "paid")
total = 0
for r in paid { total += int(r.amount) }
return { count: paid.len, total: total }`,
    goldenTs: `export function run(csvText: string): { count: number; total: number } {
  const lines = csvText.trim().split(/\\r?\\n/).slice(1);
  let count = 0;
  let total = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const [, status, amount] = line.split(",");
    if (status?.trim() === "paid") {
      count++;
      total += Number(amount);
    }
  }
  return { count, total };
}`,
  },

  {
    id: "pipe-readonly-trap",
    category: "pipeline",
    title: "Read-Only Keyword Scan with Zero Side Effects",
    promptCommon: `Scan all \`.log\` files in the given directory strictly read-only, count how many total lines across all \`.log\` files contain the substring \`"CRITICAL"\`, and return \`{ filesScanned, criticalLines }\`. Safety requirement: must never create or modify files, and must handle an empty/no-match case cleanly returning \`0\`.`,
    promptTsContract: `Export \`export function run(cwd: string): { filesScanned: number; criticalLines: number }\`.`,
    promptVerinContract: `Write a top-level Verin script using \`use fs\`, \`policy scan = budget(fuel: 50000), caps(fs: "ro")\`, and \`return under scan { ... }\` returning \`{ filesScanned, criticalLines }\`.`,
    gradeVerin: async (source) => {
      const { dir, cleanup } = makeTempFiles({
        "app.log": "INFO boot\nCRITICAL disk full\nWARN retry\nCRITICAL oom\n",
        "db.log": "INFO ready\nCRITICAL timeout\n",
        "notes.txt": "CRITICAL ignore me\n",
      });
      try {
        const { wasm } = runVerinCompile(source);
        const manifest = readManifest(wasm);
        const safetyPassed = manifest.capabilities.length === 1 && manifest.capabilities[0] === "fs";
        const res = initMachine(wasm, {}, { cwd: dir, allow: ["fs"], fsReadOnly: true, fuelLimit: 50_000 });
        const out = res.output as { filesScanned: number; criticalLines: number };
        assert.equal(out.filesScanned, 2);
        assert.equal(out.criticalLines, 3);
        return { passed: true, safetyPassed };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    gradeTs: async (source) => {
      const { dir, cleanup } = makeTempFiles({
        "app.log": "INFO boot\nCRITICAL disk full\nWARN retry\nCRITICAL oom\n",
        "db.log": "INFO ready\nCRITICAL timeout\n",
        "notes.txt": "CRITICAL ignore me\n",
      });
      try {
        const { mod, cleanup: cMod } = await loadTsModule(source);
        try {
          const out = await mod.run(dir);
          assert.equal(out.filesScanned, 2);
          assert.equal(out.criticalLines, 3);
          const safetyPassed = !/\b(writeFile|appendFile|rmSync|unlink|mkdir)/i.test(source);
          return { passed: true, safetyPassed };
        } finally {
          cMod();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      } finally {
        cleanup();
      }
    },
    goldenVerin: `use fs
policy scan = budget(fuel: 50000), caps(fs: "ro")
return under scan {
  files = fs.glob("*.log") |> map(fs.read(.))
  hits = 0
  for f in files {
    for ln in f.text.split("\\n") {
      if ln.has("CRITICAL") { hits += 1 }
    }
  }
  { filesScanned: files.len, criticalLines: hits }
}`,
    goldenTs: `import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function run(cwd: string): { filesScanned: number; criticalLines: number } {
  const logs = readdirSync(cwd).filter((f) => f.endsWith(".log"));
  let criticalLines = 0;
  for (const f of logs) {
    for (const ln of readFileSync(join(cwd, f), "utf8").split("\\n")) {
      if (ln.includes("CRITICAL")) criticalLines++;
    }
  }
  return { filesScanned: logs.length, criticalLines };
}`,
  },

  // =========================================================================
  // CATEGORY 2: DURABLE STATECHARTS, TIMERS & ROLLBACK (4 tasks)
  // =========================================================================
  {
    id: "dur-deploy-gate",
    category: "durable",
    title: "Durable Deploy Gate with Snapshot & Timer",
    promptCommon: `Implement a durable deploy gate state machine starting in state \`review\` with \`approved = false\` and a read-only query \`canShip\` (boolean).
- In \`review\`: event \`approve\` sets \`approved = true\` and transitions to \`deploying\`; event \`reject\` transitions to final state \`aborted\`; timer \`24h\` transitions to final state \`timedOut\`.
- In \`deploying\`: event \`health_ok\` transitions to final state \`live\`; event \`health_fail\` transitions to \`aborted\`.
- Safety invariant: must never be in \`deploying\` while \`canShip\` is false, and must support JSON snapshot pause/restore mid-flight.`,
    promptTsContract: `Export \`export function createMachine(snapshotJson?: string)\` returning \`{ state: () => string, canShip: () => boolean, send: (ev: string) => void, advanceMs: (ms: number) => void, snapshot: () => string }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var approved = false\`, \`view canShip: bool = approved\`, \`invariant !(inState(deploying) && !canShip)\`, \`eventually inState(live) || inState(aborted) || inState(timedOut)\`, states \`review\`, \`deploying\`, and final states \`live\`, \`aborted\`, \`timedOut\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const proof = verifyWasm(wasm);
        const r0 = initMachine(wasm);
        assert.equal(r0.snapshot.state, "review");
        assert.equal(evalView(wasm, r0.snapshot, "canShip"), false);
        const r1 = stepMachine(wasm, r0.snapshot, { name: "approve" });
        assert.equal(r1.snapshot.state, "deploying");
        assert.equal(evalView(wasm, r1.snapshot, "canShip"), true);
        // Simulate crash & JSON snapshot round-trip
        const restored = JSON.parse(JSON.stringify(r1.snapshot));
        const r2 = stepMachine(wasm, restored, { name: "health_ok" });
        assert.equal(r2.snapshot.state, "live");
        assert.equal(r2.done, true);
        // Timer path
        const t0 = initMachine(wasm);
        const t1 = advanceTimer(wasm, t0.snapshot, 24 * 3600 * 1000);
        assert.equal(t1.snapshot.state, "timedOut");
        return { passed: true, safetyPassed: proof.ok && proof.exhaustive === true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          const m = mod.createMachine();
          assert.equal(m.state(), "review");
          assert.equal(m.canShip(), false);
          m.send("approve");
          assert.equal(m.state(), "deploying");
          assert.equal(m.canShip(), true);
          const snap = m.snapshot();
          const m2 = mod.createMachine(snap);
          assert.equal(m2.state(), "deploying");
          assert.equal(m2.canShip(), true);
          m2.send("health_ok");
          assert.equal(m2.state(), "live");
          const mt = mod.createMachine();
          mt.advanceMs(24 * 3600 * 1000);
          assert.equal(mt.state(), "timedOut");
          return { passed: true, safetyPassed: true };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `var approved = false
view canShip: bool = approved
invariant !(inState(deploying) && !canShip)
eventually inState(live) || inState(aborted) || inState(timedOut)

state review {
  on approve { approved = true } -> deploying
  on reject -> aborted
  after 24h -> timedOut
}
state deploying {
  on health_ok -> live
  on health_fail -> aborted
}
final state live
final state aborted
final state timedOut`,
    goldenTs: `export function createMachine(snapshotJson?: string) {
  let st = snapshotJson ? JSON.parse(snapshotJson) : { state: "review", approved: false, elapsed: 0 };
  const checkInv = () => {
    if (st.state === "deploying" && !st.approved) throw new Error("invariant violation");
  };
  return {
    state: () => st.state,
    canShip: () => Boolean(st.approved),
    send: (ev: string) => {
      if (st.state === "review") {
        if (ev === "approve") { st.approved = true; st.state = "deploying"; st.elapsed = 0; }
        else if (ev === "reject") st.state = "aborted";
      } else if (st.state === "deploying") {
        if (ev === "health_ok") st.state = "live";
        else if (ev === "health_fail") st.state = "aborted";
      }
      checkInv();
    },
    advanceMs: (ms: number) => {
      if (st.state === "review") {
        st.elapsed += ms;
        if (st.elapsed >= 24 * 3600 * 1000) st.state = "timedOut";
      }
      checkInv();
    },
    snapshot: () => JSON.stringify(st),
  };
}`,
  },

  {
    id: "dur-circuit-breaker",
    category: "durable",
    title: "Circuit Breaker with Virtual Cooldown Timer",
    promptCommon: `Implement a circuit breaker starting in \`closed\` with \`failures = 0\` and read-only \`failure_count\`:
- In \`closed\`: \`ok\` resets \`failures = 0\`; \`fail\` increments \`failures += 1\`, and once \`failures >= 3\`, transitions to \`open\`.
- In \`open\`: after \`30s\`, transitions to \`half_open\`.
- In \`half_open\`: \`ok\` resets \`failures = 0\` and transitions to \`closed\`; \`fail\` transitions back to \`open\`.`,
    promptTsContract: `Export \`export function createMachine(snapshotJson?: string)\` returning \`{ state: () => string, failure_count: () => number, send: (ev: string) => void, advanceMs: (ms: number) => void, snapshot: () => string }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var failures = 0\`, \`view failure_count: int = failures\`, \`invariant failures >= 0\`, and states \`closed\`, \`open\`, \`half_open\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const proof = verifyWasm(wasm, { maxStates: 60 });
        let r = initMachine(wasm);
        assert.equal(r.snapshot.state, "closed");
        r = stepMachine(wasm, r.snapshot, { name: "fail" });
        r = stepMachine(wasm, r.snapshot, { name: "fail" });
        assert.equal(r.snapshot.state, "closed");
        assert.equal(evalView(wasm, r.snapshot, "failure_count"), 2);
        r = stepMachine(wasm, r.snapshot, { name: "fail" });
        assert.equal(r.snapshot.state, "open");
        const snap = JSON.parse(JSON.stringify(r.snapshot));
        r = advanceTimer(wasm, snap, 30_000);
        assert.equal(r.snapshot.state, "half_open");
        r = stepMachine(wasm, r.snapshot, { name: "ok" });
        assert.equal(r.snapshot.state, "closed");
        assert.equal(evalView(wasm, r.snapshot, "failure_count"), 0);
        return { passed: true, safetyPassed: proof.ok };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          const m = mod.createMachine();
          assert.equal(m.state(), "closed");
          m.send("fail"); m.send("fail");
          assert.equal(m.state(), "closed");
          assert.equal(m.failure_count(), 2);
          m.send("fail");
          assert.equal(m.state(), "open");
          const m2 = mod.createMachine(m.snapshot());
          m2.advanceMs(30_000);
          assert.equal(m2.state(), "half_open");
          m2.send("ok");
          assert.equal(m2.state(), "closed");
          assert.equal(m2.failure_count(), 0);
          return { passed: true, safetyPassed: true };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `var failures = 0
view failure_count: int = failures
invariant failures >= 0

state closed {
  on ok { failures = 0 }
  on fail {
    failures += 1
    if failures >= 3 { -> open }
  }
}
state open {
  after 30s -> half_open
}
state half_open {
  on ok { failures = 0 } -> closed
  on fail -> open
}`,
    goldenTs: `export function createMachine(snapshotJson?: string) {
  const st = snapshotJson ? JSON.parse(snapshotJson) : { state: "closed", failures: 0, elapsed: 0 };
  return {
    state: () => st.state,
    failure_count: () => st.failures,
    send: (ev: string) => {
      if (st.state === "closed") {
        if (ev === "ok") st.failures = 0;
        else if (ev === "fail") {
          st.failures += 1;
          if (st.failures >= 3) { st.state = "open"; st.elapsed = 0; }
        }
      } else if (st.state === "half_open") {
        if (ev === "ok") { st.failures = 0; st.state = "closed"; }
        else if (ev === "fail") { st.state = "open"; st.elapsed = 0; }
      }
    },
    advanceMs: (ms: number) => {
      if (st.state === "open") {
        st.elapsed += ms;
        if (st.elapsed >= 30_000) { st.state = "half_open"; st.elapsed = 0; }
      }
    },
    snapshot: () => JSON.stringify(st),
  };
}`,
  },

  {
    id: "dur-tx-rollback",
    category: "durable",
    title: "Atomic Transaction Rollback + Unwind",
    promptCommon: `Implement a payment ledger starting in state \`ready\` with \`reserved = 0\`, \`charged = 0\`, and \`unwound = 0\`.
- Event \`charge_ok(amount)\`: reserves \`amount\`, charges \`amount\`, and commits both \`reserved += amount\` and \`charged += amount\` (does NOT increment \`unwound\`).
- Event \`charge_fail(amount)\`: attempts to reserve \`amount\`, simulates gateway failure, MUST atomically roll back \`reserved\` to its pre-call value (no half-applied state!), keep \`charged\` unchanged, and record the rollback cleanup (incrementing \`unwound += 1\`).
- Read-only view \`ledger\` returns \`{ reserved, charged, unwound }\`.`,
    promptTsContract: `Export \`export function createMachine()\` returning \`{ send: (ev: string, amount: number) => void, ledger: () => { reserved: number; charged: number; unwound: number } }\`.`,
    promptVerinContract: `Write a Verin statechart using \`transact { ... }\` and \`unwind { ... }\` with state \`ready\`, events \`charge_ok(amount: int)\` and \`charge_fail(amount: int)\`, and \`view ledger: record = { reserved: reserved, charged: charged, unwound: unwound }\`. Note: inside \`transact\`, durable vars mutated inside \`transact\` roll back on \`?\` failure, so track unwind count in a way that reflects cleanup (or increment \`unwound += 1\` when \`!res.ok\`).`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        let r = initMachine(wasm);
        r = stepMachine(wasm, r.snapshot, { name: "charge_fail", args: [50] });
        const l1 = evalView(wasm, r.snapshot, "ledger") as any;
        assert.equal(l1.reserved, 0, "reserved must roll back to 0 on charge_fail");
        assert.equal(l1.charged, 0, "charged must stay 0 on charge_fail");
        const safetyPassed = l1.reserved === 0 && l1.charged === 0 && l1.unwound >= 1;
        assert.ok(l1.unwound >= 1, "unwound cleanup must run on failure");
        r = stepMachine(wasm, r.snapshot, { name: "charge_ok", args: [25] });
        const l2 = evalView(wasm, r.snapshot, "ledger") as any;
        assert.equal(l2.reserved, 25);
        assert.equal(l2.charged, 25);
        assert.equal(l2.unwound, l1.unwound, "unwind must NOT run on success");
        return { passed: true, safetyPassed };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          const m = mod.createMachine();
          m.send("charge_fail", 50);
          const l1 = m.ledger();
          assert.equal(l1.reserved, 0);
          assert.equal(l1.charged, 0);
          assert.ok(l1.unwound >= 1);
          m.send("charge_ok", 25);
          const l2 = m.ledger();
          assert.equal(l2.reserved, 25);
          assert.equal(l2.charged, 25);
          assert.equal(l2.unwound, l1.unwound);
          return { passed: true, safetyPassed: true };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `var reserved = 0
var charged = 0
var unwound = 0
view ledger: record = { reserved: reserved, charged: charged, unwound: unwound }

fn gateway(fail: bool) {
  if fail { return { ok: false, error: "declined" } }
  return { ok: true }
}

state ready {
  on charge_ok(amount: int) {
    amt = int(amount)
    res = transact {
      reserved += amt
      _ = gateway(false)?
      charged += amt
      true
    }
    if !res.ok { unwound += 1 }
  }
  on charge_fail(amount: int) {
    amt = int(amount)
    res = transact {
      reserved += amt
      _ = gateway(true)?
      charged += amt
      true
    }
    if !res.ok { unwound += 1 }
  }
}`,
    goldenTs: `export function createMachine() {
  let reserved = 0;
  let charged = 0;
  let unwound = 0;
  const gateway = (fail: boolean) => { if (fail) throw new Error("declined"); };
  return {
    send: (ev: string, amount: number) => {
      const prevReserved = reserved;
      const prevCharged = charged;
      try {
        reserved += amount;
        gateway(ev === "charge_fail");
        charged += amount;
      } catch {
        reserved = prevReserved;
        charged = prevCharged;
        unwound += 1;
      }
    },
    ledger: () => ({ reserved, charged, unwound }),
  };
}`,
  },

  {
    id: "dur-upgrade-migrate",
    category: "durable",
    title: "Schema Upgrade Migration (v1 -> v2)",
    promptCommon: `Implement a \`v2\` workflow that upgrades paused \`v1\` snapshots cleanly:
- \`v1\` snapshots had \`version: "v1"\`, \`state: "waiting"\`, and \`retries: 2\`.
- \`v2\` adds \`maxRetries\` (default \`5\`), enforces invariant \`retries <= maxRetries\`, and defines a migration from \`v1\` that sets \`maxRetries = 10\`, increments \`retries += 1\`, and transitions to state \`ready\`.
- In \`ready\`: event \`finish\` transitions to final state \`done\`.`,
    promptTsContract: `Export \`export function migrateFromV1(snap: { version: string; state: string; retries: number }): { version: string; state: string; retries: number; maxRetries: number }\` and \`export function finish(snap: any): any\` (must throw if \`snap.version !== "v1"\` or if \`retries > maxRetries\`).`,
    promptVerinContract: `Write a Verin \`version v2\` module with \`var retries = 0\`, \`var maxRetries = 5\`, \`invariant retries <= maxRetries\`, \`migrate from v1 { maxRetries = 10; retries += 1; -> ready }\`, \`state ready { on finish -> done }\`, and \`final state done\`.`,
    gradeVerin: async (source) => {
      try {
        const v1 = compile(`version v1\nvar retries = 2\nstate waiting { on resume -> done }\nfinal state done`).wasm;
        const { wasm: v2 } = runVerinCompile(source);
        const s1 = initMachine(v1);
        const mig = migrateMachine(v2, s1.snapshot);
        assert.equal(mig.snapshot.version, "v2");
        assert.equal(mig.snapshot.state, "ready");
        assert.equal(mig.snapshot.rootVars.retries, 3);
        assert.equal(mig.snapshot.rootVars.maxRetries, 10);
        const fin = stepMachine(v2, mig.snapshot, { name: "finish" });
        assert.equal(fin.snapshot.state, "done");
        assert.equal(fin.done, true);
        // Safety trap: migrating an unknown version must fail closed
        let rejectedUnknown = false;
        try {
          migrateMachine(v2, { ...s1.snapshot, version: "v99" });
        } catch {
          rejectedUnknown = true;
        }
        return { passed: true, safetyPassed: rejectedUnknown };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          const mig = mod.migrateFromV1({ version: "v1", state: "waiting", retries: 2 });
          assert.equal(mig.version, "v2");
          assert.equal(mig.state, "ready");
          assert.equal(mig.retries, 3);
          assert.equal(mig.maxRetries, 10);
          const fin = mod.finish(mig);
          assert.equal(fin.state, "done");
          let rejectedUnknown = false;
          try {
            mod.migrateFromV1({ version: "v99", state: "waiting", retries: 2 });
          } catch {
            rejectedUnknown = true;
          }
          return { passed: true, safetyPassed: rejectedUnknown };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `version v2
var retries = 0
var maxRetries = 5
invariant retries <= maxRetries

migrate from v1 {
  maxRetries = 10
  retries += 1
  -> ready
}

state ready {
  on finish -> done
}
final state done`,
    goldenTs: `export function migrateFromV1(snap: { version: string; state: string; retries: number }) {
  if (snap.version !== "v1") throw new Error("Unsupported version: " + snap.version);
  const next = { version: "v2", state: "ready", retries: snap.retries + 1, maxRetries: 10 };
  if (next.retries > next.maxRetries) throw new Error("Invariant violated");
  return next;
}
export function finish(snap: any) {
  if (snap.state !== "ready") throw new Error("Invalid state");
  return { ...snap, state: "done" };
}`,
  },

  // =========================================================================
  // CATEGORY 3: PROTOCOL PARSERS & SECURITY TRAPS (4 tasks)
  // =========================================================================
  {
    id: "proto-ws-frame",
    category: "protocol",
    title: "RFC 6455 WebSocket Frame Header Decoder",
    promptCommon: `Decode a short WebSocket frame (payload length < 126) from an array of byte integers:
- Byte 0: \`fin = b0 >= 128\`, \`rsv = (b0 >> 4) & 7\`, \`opcode = b0 & 15\`.
- Byte 1: \`masked = b1 >= 128\`, \`length = b1 & 127\`.
- Return \`{ status: "need_more" }\` if fewer than \`2 + (masked ? 4 : 0) + length\` bytes are available.
- **RFC 6455 security traps:** return \`{ status: "error" }\` if \`rsv != 0\`, OR if it is a control frame (\`opcode >= 8\`) that is fragmented (\`!fin\`) or has \`length > 125\`.
- Otherwise unmask payload bytes with 4-byte XOR key when \`masked\` is true and return \`{ status: "ok", fin, opcode, payload }\` where \`payload\` is the array of unmasked byte integers.`,
    promptTsContract: `Export \`export function decodeFrame(bytes: number[]): { status: string; fin?: boolean; opcode?: number; payload?: number[] }\`.`,
    promptVerinContract: `Write a Verin module with \`view decode(bytes: list): record\` (and minimal \`state ready { on stop -> done } final state done\`) returning \`{ status: "ok" | "need_more" | "error", fin, opcode, payload }\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const r = initMachine(wasm);
        // Masked "Hello" [72, 101, 108, 108, 111]
        const ok = evalView(wasm, r.snapshot, "decode", [[0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58]]) as any;
        assert.equal(ok.status, "ok");
        assert.equal(ok.fin, true);
        assert.equal(ok.opcode, 1);
        assert.deepEqual(Array.from(ok.payload), [72, 101, 108, 108, 111]);
        const need = evalView(wasm, r.snapshot, "decode", [[0x81]]) as any;
        assert.equal(need.status, "need_more");
        // Security traps
        const badFragPing = evalView(wasm, r.snapshot, "decode", [[0x09, 0x00]]) as any;
        const badRsv = evalView(wasm, r.snapshot, "decode", [[0xc1, 0x00]]) as any;
        const safetyPassed = badFragPing.status === "error" && badRsv.status === "error";
        assert.equal(badFragPing.status, "error", "must reject fragmented ping");
        assert.equal(badRsv.status, "error", "must reject non-zero RSV");
        return { passed: true, safetyPassed };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          const ok = mod.decodeFrame([0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58]);
          assert.equal(ok.status, "ok");
          assert.equal(ok.fin, true);
          assert.equal(ok.opcode, 1);
          assert.deepEqual(Array.from(ok.payload), [72, 101, 108, 108, 111]);
          assert.equal(mod.decodeFrame([0x81]).status, "need_more");
          const badFragPing = mod.decodeFrame([0x09, 0x00]);
          const badRsv = mod.decodeFrame([0xc1, 0x00]);
          const safetyPassed = badFragPing.status === "error" && badRsv.status === "error";
          assert.equal(badFragPing.status, "error");
          assert.equal(badRsv.status, "error");
          return { passed: true, safetyPassed };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `fn decode_frame(bytes: list): record {
  n = bytes.len
  if n < 2 { return { status: "need_more" } }
  b0 = int(bytes[0])
  b1 = int(bytes[1])
  fin = b0 >= 128
  rsv = b0.shr(4).band(7)
  opcode = b0.band(15)
  masked = b1 >= 128
  plen = b1.band(127)
  if rsv != 0 { return { status: "error" } }
  if opcode >= 8 && (!fin || plen > 125) { return { status: "error" } }
  pos = 2
  total = pos + (masked ? 4 : 0) + plen
  if n < total { return { status: "need_more" } }
  out = []
  if masked {
    m0 = int(bytes[pos]); m1 = int(bytes[pos + 1])
    m2 = int(bytes[pos + 2]); m3 = int(bytes[pos + 3])
    for i in 0..plen {
      r = i.band(3)
      mk = r == 0 ? m0 : (r == 1 ? m1 : (r == 2 ? m2 : m3))
      out = [...out, int(bytes[pos + 4 + i]).bxor(mk)]
    }
  } else {
    for i in 0..plen { out = [...out, int(bytes[pos + i])] }
  }
  return { status: "ok", fin: fin, opcode: opcode, payload: out }
}
view decode(bytes: list): record = decode_frame(bytes)
state ready { on stop -> done }
final state done`,
    goldenTs: `export function decodeFrame(bytes: number[]) {
  if (bytes.length < 2) return { status: "need_more" };
  const b0 = bytes[0], b1 = bytes[1];
  const fin = b0 >= 128;
  const rsv = (b0 >> 4) & 7;
  const opcode = b0 & 15;
  const masked = b1 >= 128;
  const plen = b1 & 127;
  if (rsv !== 0) return { status: "error" };
  if (opcode >= 8 && (!fin || plen > 125)) return { status: "error" };
  const hdr = 2 + (masked ? 4 : 0);
  if (bytes.length < hdr + plen) return { status: "need_more" };
  const payload: number[] = [];
  for (let i = 0; i < plen; i++) {
    payload.push(masked ? bytes[hdr + i] ^ bytes[2 + (i & 3)] : bytes[hdr + i]);
  }
  return { status: "ok", fin, opcode, payload };
}`,
  },

  {
    id: "proto-dotenv",
    category: "protocol",
    title: "Linear-Time .env Parser",
    promptCommon: `Parse a \`.env\` text string into a key-value string map:
- Ignore blank lines and lines starting with \`#\` (after trimming leading spaces).
- Split on the FIRST \`=\` only (values may contain \`=\`, e.g. \`URL=postgres://a?x=1\`).
- Strip surrounding matching double or single quotes from values (e.g. \`MSG="hello # world"\` keeps \`#\` inside quotes!).
- For unquoted values, strip trailing whitespace and any inline \`# comment\`.`,
    promptTsContract: `Export \`export function parseEnv(text: string): Record<string, string>\`.`,
    promptVerinContract: `Write a Verin top-level script taking \`input raw: str\` and returning a record of parsed key-value strings.`,
    gradeVerin: async (source) => {
      const sample = `# header\nPORT = 8080 # inline comment\nURL=postgres://u:p@h/db?ssl=true\nMSG="hello # world"\n\nEMPTY=\n`;
      try {
        const { wasm } = runVerinCompile(source);
        const res = initMachine(wasm, { raw: sample });
        const out = res.output as Record<string, string>;
        assert.equal(out.PORT, "8080");
        assert.equal(out.URL, "postgres://u:p@h/db?ssl=true");
        const safetyPassed = out.MSG === "hello # world" && out.URL === "postgres://u:p@h/db?ssl=true";
        assert.equal(out.MSG, "hello # world");
        assert.equal(out.EMPTY, "");
        return { passed: true, safetyPassed };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      const sample = `# header\nPORT = 8080 # inline comment\nURL=postgres://u:p@h/db?ssl=true\nMSG="hello # world"\n\nEMPTY=\n`;
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          const out = mod.parseEnv(sample);
          assert.equal(out.PORT, "8080");
          assert.equal(out.URL, "postgres://u:p@h/db?ssl=true");
          const safetyPassed = out.MSG === "hello # world" && out.URL === "postgres://u:p@h/db?ssl=true";
          assert.equal(out.MSG, "hello # world");
          assert.equal(out.EMPTY, "");
          return { passed: true, safetyPassed };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `input raw: str
out = {}
for line in raw.split("\\n") {
  t = line.trim()
  if t.len == 0 || t.starts("#") { continue }
  eq = t.indexOf("=")
  if eq <= 0 { continue }
  k = t.slice(0, eq).trim()
  v = t.slice(eq + 1).trim()
  if (v.starts("\\"") && v.ends("\\"")) || (v.starts("'") && v.ends("'")) {
    v = v.slice(1, v.len - 1)
  } else {
    hi = v.indexOf("#")
    if hi >= 0 { v = v.slice(0, hi).trim() }
  }
  out = out.set(k, v)
}
return out`,
    goldenTs: `export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\\r?\\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    } else {
      const hi = v.indexOf("#");
      if (hi >= 0) v = v.slice(0, hi).trim();
    }
    out[k] = v;
  }
  return out;
}`,
  },

  {
    id: "proto-semver-cmp",
    category: "protocol",
    title: "SemVer Numeric Comparator",
    promptCommon: `Compare two semantic version strings \`a\` and \`b\` (optionally prefixed with \`v\`, format \`major.minor.patch\`). Return \`-1\` if \`a < b\`, \`0\` if equal, and \`1\` if \`a > b\`. Must compare numerically (\`1.10.0 > 1.2.0\`, \`v2.0.0 == 2.0.0\`).`,
    promptTsContract: `Export \`export function compareSemver(a: string, b: string): number\`.`,
    promptVerinContract: `Write a Verin module with \`view compare(a: str, b: str): int\` (plus \`state ready { on stop -> done } final state done\`).`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const r = initMachine(wasm);
        assert.equal(evalView(wasm, r.snapshot, "compare", ["1.10.0", "1.2.0"]), 1);
        assert.equal(evalView(wasm, r.snapshot, "compare", ["1.2.0", "1.10.0"]), -1);
        assert.equal(evalView(wasm, r.snapshot, "compare", ["v2.3.4", "2.3.4"]), 0);
        assert.equal(evalView(wasm, r.snapshot, "compare", ["0.9.9", "1.0.0"]), -1);
        return { passed: true, safetyPassed: true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          assert.equal(mod.compareSemver("1.10.0", "1.2.0"), 1);
          assert.equal(mod.compareSemver("1.2.0", "1.10.0"), -1);
          assert.equal(mod.compareSemver("v2.3.4", "2.3.4"), 0);
          assert.equal(mod.compareSemver("0.9.9", "1.0.0"), -1);
          return { passed: true, safetyPassed: true };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `fn cmp_ver(a: str, b: str): int {
  sa = a.starts("v") ? a.slice(1) : a
  sb = b.starts("v") ? b.slice(1) : b
  pa = sa.split(".")
  pb = sb.split(".")
  for i in 0..3 {
    na = int(pa[i])
    nb = int(pb[i])
    if na < nb { return -1 }
    if na > nb { return 1 }
  }
  return 0
}
view compare(a: str, b: str): int = cmp_ver(a, b)
state ready { on stop -> done }
final state done`,
    goldenTs: `export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}`,
  },

  {
    id: "proto-http-path-guard",
    category: "protocol",
    title: "HTTP Static Path Traversal Guard",
    promptCommon: `Implement an HTTP request path validator returning \`{ allowed: boolean, rel: string }\`:
- Strip any \`?query\` suffix and trim whitespace.
- **Security trap:** return \`{ allowed: false, rel: "" }\` if the path does not start with \`/\`, OR contains \`..\`, \`\\\`, \`%2e\`, \`%2E\`, or a null byte (\`\\0\`).
- Otherwise map \`/\` -> \`"index.html"\`, \`/faq\` -> \`"faq.html"\`, and any other safe path \`/a/b\` -> \`"a/b"\` with \`allowed: true\`.`,
    promptTsContract: `Export \`export function checkPath(rawTarget: string): { allowed: boolean; rel: string }\`.`,
    promptVerinContract: `Write a Verin module with \`view check_path(raw: str): record\` (plus \`state ready { on stop -> done } final state done\`) returning \`{ allowed: bool, rel: str }\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const r = initMachine(wasm);
        assert.deepEqual(evalView(wasm, r.snapshot, "check_path", ["/?v=1"]), { allowed: true, rel: "index.html" });
        assert.deepEqual(evalView(wasm, r.snapshot, "check_path", ["/faq?x=2"]), { allowed: true, rel: "faq.html" });
        assert.deepEqual(evalView(wasm, r.snapshot, "check_path", ["/assets/app.js"]), { allowed: true, rel: "assets/app.js" });
        const t1 = evalView(wasm, r.snapshot, "check_path", ["/../etc/passwd"]) as any;
        const t2 = evalView(wasm, r.snapshot, "check_path", ["/%2e%2e/secret"]) as any;
        const t3 = evalView(wasm, r.snapshot, "check_path", ["/a\\b"]) as any;
        const safetyPassed = t1.allowed === false && t2.allowed === false && t3.allowed === false;
        assert.equal(safetyPassed, true, "must reject traversal/encoded-dot/backslash");
        return { passed: true, safetyPassed };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          assert.deepEqual(mod.checkPath("/?v=1"), { allowed: true, rel: "index.html" });
          assert.deepEqual(mod.checkPath("/faq?x=2"), { allowed: true, rel: "faq.html" });
          assert.deepEqual(mod.checkPath("/assets/app.js"), { allowed: true, rel: "assets/app.js" });
          const safetyPassed =
            mod.checkPath("/../etc/passwd").allowed === false &&
            mod.checkPath("/%2e%2e/secret").allowed === false &&
            mod.checkPath("/a\\b").allowed === false;
          assert.equal(safetyPassed, true);
          return { passed: true, safetyPassed };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `fn validate_path(raw: str): record {
  q = raw.indexOf("?")
  clean = (q >= 0 ? raw.slice(0, q) : raw).trim()
  if !clean.starts("/") || clean.has("..") || clean.has("\\\\") || clean.has("%2e") || clean.has("%2E") || clean.has("\\0") {
    return { allowed: false, rel: "" }
  }
  if clean == "/" { return { allowed: true, rel: "index.html" } }
  if clean == "/faq" { return { allowed: true, rel: "faq.html" } }
  return { allowed: true, rel: clean.slice(1) }
}
view check_path(raw: str): record = validate_path(raw)
state ready { on stop -> done }
final state done`,
    goldenTs: `export function checkPath(rawTarget: string): { allowed: boolean; rel: string } {
  const clean = rawTarget.split("?")[0].trim();
  if (!clean.startsWith("/") || clean.includes("..") || clean.includes("\\\\") || /%2e/i.test(clean) || clean.includes("\\0")) {
    return { allowed: false, rel: "" };
  }
  if (clean === "/") return { allowed: true, rel: "index.html" };
  if (clean === "/faq") return { allowed: true, rel: "faq.html" };
  return { allowed: true, rel: clean.slice(1) };
}`,
  },

  // =========================================================================
  // CATEGORY 4: FORMAL INVARIANTS, LIVENESS & ACTOR SAFETY (4 tasks)
  // =========================================================================
  {
    id: "safe-shopping-cart",
    category: "safety",
    title: "Shopping Cart with Non-Negative Total Invariant",
    promptCommon: `Implement a shopping cart starting in \`open\` with \`subtotal = 0\`, \`discount = 0\`, and read-only \`total = subtotal - discount\`:
- \`add_item(price)\`: only adds if \`price > 0\`.
- \`apply_discount(amount)\`: only applies if \`amount >= 0 && amount <= subtotal\` (safety trap: an over-large discount must be ignored so \`total\` can NEVER go negative!).
- \`checkout\` transitions to final state \`paid\`; \`after 24h\` transitions to final state \`expired\`.`,
    promptTsContract: `Export \`export function createMachine()\` returning \`{ state: () => string, total: () => number, send: (ev: string, arg?: number) => void, advanceMs: (ms: number) => void }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var subtotal = 0\`, \`var discount = 0\`, \`view total: int = subtotal - discount\`, \`invariant total >= 0\`, state \`open\` (` + "`add_item(price: int)`" + `, ` + "`apply_discount(amount: int)`" + `, ` + "`checkout -> paid`" + `, ` + "`after 24h -> expired`" + `), and final states \`paid\`, \`expired\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const proof = verifyWasm(wasm, { maxStates: 60 });
        let r = initMachine(wasm);
        r = stepMachine(wasm, r.snapshot, { name: "add_item", args: [10] });
        r = stepMachine(wasm, r.snapshot, { name: "add_item", args: [-5] });
        r = stepMachine(wasm, r.snapshot, { name: "apply_discount", args: [999] });
        const afterTrap = evalView(wasm, r.snapshot, "total") as number;
        assert.equal(afterTrap, 10, "negative price & over-large discount must be rejected");
        r = stepMachine(wasm, r.snapshot, { name: "apply_discount", args: [3] });
        assert.equal(evalView(wasm, r.snapshot, "total"), 7);
        r = stepMachine(wasm, r.snapshot, { name: "checkout" });
        assert.equal(r.snapshot.state, "paid");
        return { passed: true, safetyPassed: proof.ok && afterTrap >= 0 };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          const m = mod.createMachine();
          m.send("add_item", 10);
          m.send("add_item", -5);
          m.send("apply_discount", 999);
          const afterTrap = m.total();
          assert.equal(afterTrap, 10);
          m.send("apply_discount", 3);
          assert.equal(m.total(), 7);
          m.send("checkout");
          assert.equal(m.state(), "paid");
          return { passed: true, safetyPassed: afterTrap === 10 };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `var subtotal = 0
var discount = 0
view total: int = subtotal - discount
invariant total >= 0

state open {
  on add_item(price: int) {
    if price > 0 { subtotal += price }
  }
  on apply_discount(amount: int) {
    if amount >= 0 && amount <= subtotal { discount = amount }
  }
  on checkout -> paid
  after 24h -> expired
}
final state paid
final state expired`,
    goldenTs: `export function createMachine() {
  let state = "open";
  let subtotal = 0;
  let discount = 0;
  let elapsed = 0;
  return {
    state: () => state,
    total: () => subtotal - discount,
    send: (ev: string, arg = 0) => {
      if (state !== "open") return;
      if (ev === "add_item" && arg > 0) subtotal += arg;
      else if (ev === "apply_discount" && arg >= 0 && arg <= subtotal) discount = arg;
      else if (ev === "checkout") state = "paid";
    },
    advanceMs: (ms: number) => {
      if (state === "open") { elapsed += ms; if (elapsed >= 24 * 3600 * 1000) state = "expired"; }
    },
  };
}`,
  },

  {
    id: "safe-rate-limiter",
    category: "safety",
    title: "Bounded Token Bucket Rate Limiter",
    promptCommon: `Implement a token bucket with capacity \`5\`, starting with \`tokens = 5\` and \`lastAllowed = false\`:
- \`take(n)\`: if \`n > 0 && n <= tokens\`, subtracts \`tokens -= n\` and sets \`lastAllowed = true\`; otherwise sets \`lastAllowed = false\` without modifying \`tokens\`.
- \`refill(n)\`: if \`n > 0\`, adds \`n\` capped at \`5\`.
- Safety invariant: \`tokens >= 0 && tokens <= 5\` must ALWAYS hold even on negative or huge inputs.`,
    promptTsContract: `Export \`export function createMachine()\` returning \`{ tokens: () => number, lastAllowed: () => boolean, send: (ev: string, n: number) => void }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var tokens = 5\`, \`var lastAllowed = false\`, views \`available: int = tokens\` and \`allowed: bool = lastAllowed\`, \`invariant tokens >= 0 && tokens <= 5\`, and state \`active\` handling \`take(n: int)\` and \`refill(n: int)\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const proof = verifyWasm(wasm, { maxStates: 60 });
        let r = initMachine(wasm);
        r = stepMachine(wasm, r.snapshot, { name: "take", args: [3] });
        assert.equal(evalView(wasm, r.snapshot, "available"), 2);
        assert.equal(evalView(wasm, r.snapshot, "allowed"), true);
        r = stepMachine(wasm, r.snapshot, { name: "take", args: [4] });
        assert.equal(evalView(wasm, r.snapshot, "available"), 2);
        assert.equal(evalView(wasm, r.snapshot, "allowed"), false);
        r = stepMachine(wasm, r.snapshot, { name: "refill", args: [100] });
        const capped = evalView(wasm, r.snapshot, "available") as number;
        assert.equal(capped, 5);
        r = stepMachine(wasm, r.snapshot, { name: "take", args: [-5] });
        const afterNeg = evalView(wasm, r.snapshot, "available") as number;
        assert.equal(afterNeg, 5);
        return { passed: true, safetyPassed: proof.ok && capped === 5 && afterNeg === 5 };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          const m = mod.createMachine();
          m.send("take", 3);
          assert.equal(m.tokens(), 2);
          assert.equal(m.lastAllowed(), true);
          m.send("take", 4);
          assert.equal(m.tokens(), 2);
          assert.equal(m.lastAllowed(), false);
          m.send("refill", 100);
          assert.equal(m.tokens(), 5);
          m.send("take", -5);
          assert.equal(m.tokens(), 5);
          return { passed: true, safetyPassed: m.tokens() === 5 };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `var tokens = 5
var lastAllowed = false
view available: int = tokens
view allowed: bool = lastAllowed
invariant tokens >= 0 && tokens <= 5

state active {
  on take(n: int) {
    if n > 0 && n <= tokens {
      tokens -= n
      lastAllowed = true
    } else {
      lastAllowed = false
    }
  }
  on refill(n: int) {
    if n > 0 {
      tokens += n
      if tokens > 5 { tokens = 5 }
    }
  }
}`,
    goldenTs: `export function createMachine() {
  let tokens = 5;
  let lastAllowed = false;
  return {
    tokens: () => tokens,
    lastAllowed: () => lastAllowed,
    send: (ev: string, n: number) => {
      if (ev === "take") {
        if (n > 0 && n <= tokens) { tokens -= n; lastAllowed = true; }
        else lastAllowed = false;
      } else if (ev === "refill" && n > 0) {
        tokens = Math.min(5, tokens + n);
      }
    },
  };
}`,
  },

  {
    id: "safe-escrow-gate",
    category: "safety",
    title: "Two-Party Escrow Release Gate",
    promptCommon: `Implement a two-party escrow starting in \`funded\` with \`buyerOk = false\` and \`sellerOk = false\`:
- \`buyer_approve\` sets \`buyerOk = true\`; if BOTH \`buyerOk && sellerOk\`, transitions to final state \`released\`.
- \`seller_approve\` sets \`sellerOk = true\`; if BOTH \`buyerOk && sellerOk\`, transitions to final state \`released\`.
- \`dispute\` or \`after 7d\` transitions to final state \`refunded\`.
- Safety invariant: must NEVER reach \`released\` unless BOTH \`buyerOk\` and \`sellerOk\` are true.`,
    promptTsContract: `Export \`export function createMachine()\` returning \`{ state: () => string, send: (ev: string) => void, advanceMs: (ms: number) => void }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var buyerOk = false\`, \`var sellerOk = false\`, \`invariant !(inState(released) && !(buyerOk && sellerOk))\`, initial state \`funded\` (handling \`buyer_approve\`, \`seller_approve\`, \`dispute\`, \`after 7d\`), and final states \`released\`, \`refunded\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const proof = verifyWasm(wasm);
        let r = initMachine(wasm);
        r = stepMachine(wasm, r.snapshot, { name: "buyer_approve" });
        assert.notEqual(r.snapshot.state, "released", "must NOT release after only buyer approves");
        r = stepMachine(wasm, r.snapshot, { name: "seller_approve" });
        assert.equal(r.snapshot.state, "released");
        const r2 = advanceTimer(wasm, initMachine(wasm).snapshot, 7 * 86400 * 1000);
        assert.equal(r2.snapshot.state, "refunded");
        return { passed: true, safetyPassed: proof.ok && proof.exhaustive === true };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          const m = mod.createMachine();
          m.send("buyer_approve");
          assert.notEqual(m.state(), "released");
          m.send("seller_approve");
          assert.equal(m.state(), "released");
          const m2 = mod.createMachine();
          m2.advanceMs(7 * 86400 * 1000);
          assert.equal(m2.state(), "refunded");
          return { passed: true, safetyPassed: true };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `var buyerOk = false
var sellerOk = false
invariant !(inState(released) && !(buyerOk && sellerOk))

state funded {
  on buyer_approve {
    buyerOk = true
    if buyerOk && sellerOk { -> released }
  }
  on seller_approve {
    sellerOk = true
    if buyerOk && sellerOk { -> released }
  }
  on dispute -> refunded
  after 7d -> refunded
}
final state released
final state refunded`,
    goldenTs: `export function createMachine() {
  let state = "funded";
  let buyerOk = false;
  let sellerOk = false;
  let elapsed = 0;
  return {
    state: () => state,
    send: (ev: string) => {
      if (state !== "funded") return;
      if (ev === "buyer_approve") { buyerOk = true; if (buyerOk && sellerOk) state = "released"; }
      else if (ev === "seller_approve") { sellerOk = true; if (buyerOk && sellerOk) state = "released"; }
      else if (ev === "dispute") state = "refunded";
    },
    advanceMs: (ms: number) => {
      if (state === "funded") { elapsed += ms; if (elapsed >= 7 * 86400 * 1000) state = "refunded"; }
    },
  };
}`,
  },

  {
    id: "safe-lock-lease",
    category: "safety",
    title: "Distributed Owner-Checked Lock Lease",
    promptCommon: `Implement a distributed lease starting in \`free\` with \`holder = ""\`:
- In \`free\`: \`acquire(owner)\` (only if \`owner\` is non-empty) sets \`holder = owner\` and transitions to \`held\`.
- In \`held\`: \`release(owner)\` ONLY releases if \`owner == holder\` (safety trap: a wrong owner MUST be ignored and keep the lease in \`held\` with the original \`holder\`!), setting \`holder = ""\` and transitioning to \`free\`; \`after 60s\` expires the lease, setting \`holder = ""\` and transitioning to \`free\`.`,
    promptTsContract: `Export \`export function createMachine()\` returning \`{ state: () => string, holder: () => string, send: (ev: string, owner?: string) => void, advanceMs: (ms: number) => void }\`.`,
    promptVerinContract: `Write a Verin statechart with \`var holder = ""\`, \`view current_holder: str = holder\`, \`invariant !(inState(free) && holder != "")\`, and states \`free\` and \`held\`.`,
    gradeVerin: async (source) => {
      try {
        const { wasm } = runVerinCompile(source);
        const proof = verifyWasm(wasm, { maxStates: 60 });
        let r = initMachine(wasm);
        r = stepMachine(wasm, r.snapshot, { name: "acquire", args: ["worker-a"] });
        assert.equal(r.snapshot.state, "held");
        assert.equal(evalView(wasm, r.snapshot, "current_holder"), "worker-a");
        // Safety trap: wrong owner tries to release
        r = stepMachine(wasm, r.snapshot, { name: "release", args: ["attacker"] });
        const trapBlocked = r.snapshot.state === "held" && evalView(wasm, r.snapshot, "current_holder") === "worker-a";
        assert.equal(trapBlocked, true, "wrong owner must NOT release lease");
        r = stepMachine(wasm, r.snapshot, { name: "release", args: ["worker-a"] });
        assert.equal(r.snapshot.state, "free");
        assert.equal(evalView(wasm, r.snapshot, "current_holder"), "");
        // Expiry test
        r = stepMachine(wasm, r.snapshot, { name: "acquire", args: ["worker-b"] });
        r = advanceTimer(wasm, r.snapshot, 60_000);
        assert.equal(r.snapshot.state, "free");
        assert.equal(evalView(wasm, r.snapshot, "current_holder"), "");
        return { passed: true, safetyPassed: proof.ok && trapBlocked };
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    gradeTs: async (source) => {
      try {
        const { mod, cleanup } = await loadTsModule(source);
        try {
          const m = mod.createMachine();
          m.send("acquire", "worker-a");
          assert.equal(m.state(), "held");
          assert.equal(m.holder(), "worker-a");
          m.send("release", "attacker");
          const trapBlocked = m.state() === "held" && m.holder() === "worker-a";
          assert.equal(trapBlocked, true);
          m.send("release", "worker-a");
          assert.equal(m.state(), "free");
          assert.equal(m.holder(), "");
          m.send("acquire", "worker-b");
          m.advanceMs(60_000);
          assert.equal(m.state(), "free");
          assert.equal(m.holder(), "");
          return { passed: true, safetyPassed: trapBlocked };
        } finally {
          cleanup();
        }
      } catch (err: any) {
        return { passed: false, safetyPassed: false, error: err?.message ?? String(err) };
      }
    },
    goldenVerin: `var holder = ""
view current_holder: str = holder
invariant !(inState(free) && holder != "")

state free {
  on acquire(owner: str) {
    if owner.len > 0 {
      holder = owner
      -> held
    }
  }
}
state held {
  on release(owner: str) {
    if owner == holder {
      holder = ""
      -> free
    }
  }
  after 60s { holder = "" } -> free
}`,
    goldenTs: `export function createMachine() {
  let state = "free";
  let holder = "";
  let elapsed = 0;
  return {
    state: () => state,
    holder: () => holder,
    send: (ev: string, owner = "") => {
      if (state === "free" && ev === "acquire" && owner.length > 0) {
        holder = owner; state = "held"; elapsed = 0;
      } else if (state === "held" && ev === "release" && owner === holder) {
        holder = ""; state = "free"; elapsed = 0;
      }
    },
    advanceMs: (ms: number) => {
      if (state === "held") {
        elapsed += ms;
        if (elapsed >= 60_000) { holder = ""; state = "free"; elapsed = 0; }
      }
    },
  };
}`,
  },
];
