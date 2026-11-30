import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { check } from "./checker.ts";
import { diffManifests, formatSemanticDiff, type SemanticDiffResult } from "./diff.ts";
import {
  cancelMachine,
  evalView,
  evalViews,
  initMachine,
  migrateMachine,
  readManifest,
  stepMachine,
  verifyJournal,
  type HostOptions,
  type JournalEntry,
  type Snapshot,
  type StepResult,
} from "./host.ts";
import { resolveProgramImports } from "./modules.ts";
import { parse } from "./parser.ts";
import { verifyWasm, type VerifyOptions, type VerifyResult } from "./verify.ts";
import { emitWasm, type EmitWasmOptions } from "./wasm-emit.ts";

export interface DurableRuntimeOptions {
  /** Path to SQLite database file, or `":memory:"` for an in-memory store. Defaults to `":memory:"`. */
  dbPath?: string;
  /** Default host options forwarded to `initMachine` / `stepMachine` / `migrateMachine` / `evalView`. */
  hostOptions?: HostOptions;
  /** Default WASM emit options used when registering from Verin source. */
  emitOptions?: EmitWasmOptions;
  /** Optional clock provider (epoch ms) for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

export interface RegisterWorkflowOptions {
  /** Override manifest version string (defaults to the module's declared version). */
  version?: string;
  /** Base directory for resolving `import` statements when registering Verin source. */
  baseDir?: string;
  /** Run bounded model checker (`verifyWasm`) before persisting workflow. Rejects unsafe workflows. */
  verify?: boolean;
  /** Options forwarded to `verifyWasm` when `verify: true`. */
  verifyOptions?: VerifyOptions;
  /** Emit options override for this workflow. */
  emitOptions?: EmitWasmOptions;
}

export interface WorkflowRecord {
  name: string;
  version: string;
  wasmHash: string;
  registeredAt: number;
  verifyResult?: VerifyResult;
}

export interface TimerDeadline {
  id: string;
  kind: "after" | "every";
  dueAtMs: number;
  durationMs: number;
}

export interface InstanceRecord {
  id: string;
  workflow: string;
  version: string;
  wasmHash: string;
  state: string;
  done: boolean;
  snapshot: Snapshot;
  nextTimerMs: number | null;
  nextTimerId: string | null;
  timers: TimerDeadline[];
  createdAt: number;
  updatedAt: number;
}

export interface EventLogRecord {
  seq: number;
  instanceId: string;
  eventName: string;
  args: unknown[];
  idempotencyKey: string | null;
  status: "ok" | "refused" | "migrated" | "cancelled";
  result: StepResult;
  createdAt: number;
}

export interface SpawnOptions {
  /** Specific workflow version to instantiate. Defaults to the most recently registered version. */
  version?: string;
  /** If true and an instance with `id` already exists, return the existing instance without error. */
  idempotent?: boolean;
  /** Timestamp override (epoch ms). */
  nowMs?: number;
  /** Per-call host options override. */
  hostOptions?: HostOptions;
}

export interface SendOptions {
  /** Optional idempotency key. Repeated sends with the same `(instanceId, idempotencyKey)` return the cached result. */
  idempotencyKey?: string;
  /** Timestamp override (epoch ms). */
  nowMs?: number;
  /** Per-call host options override. */
  hostOptions?: HostOptions;
}

export interface DurableStepOutcome {
  ok: boolean;
  created?: boolean;
  deduplicated?: boolean;
  record: InstanceRecord;
  stepResult: StepResult;
}

export interface TickOutcomeItem {
  instanceId: string;
  workflow: string;
  timerId: string;
  ok: boolean;
  fromState: string;
  toState: string;
  done: boolean;
}

export interface TickResult {
  fired: number;
  outcomes: TickOutcomeItem[];
}

export interface ListInstancesFilter {
  workflow?: string;
  state?: string;
  done?: boolean;
  limit?: number;
}

export interface WorkflowGraphState {
  name: string;
  isFinal: boolean;
  events: string[];
  timers: string[];
}

export interface WorkflowGraphEdge {
  from: string;
  to: string;
  label: string;
  kind: "event" | "timer";
}

export interface WorkflowGraph {
  workflow: string;
  version: string;
  initialState: string;
  finalStates: string[];
  states: WorkflowGraphState[];
  edges: WorkflowGraphEdge[];
}

export interface ReplayAuditResult {
  ok: boolean;
  instanceId: string;
  workflow: string;
  version: string;
  state: string;
  done: boolean;
  journalLength: number;
  eventLogLength: number;
  journalVerification: { ok: boolean; error?: string };
  journal: JournalEntry[];
  events: EventLogRecord[];
}

export interface WorkerHttpServerOptions {
  host?: string;
  port?: number;
  /** Timer polling interval in ms. Set to `0` to disable automatic timer polling. Defaults to `250`. */
  pollMs?: number;
  /** Max request body size in bytes. Defaults to 1 MiB. */
  maxBodyBytes?: number;
}

export interface WorkerHttpServerHandle {
  url: string;
  host: string;
  port: number;
  server: Server;
  close(): Promise<void>;
}

interface RawWorkflowRow {
  name: string;
  version: string;
  wasm_hash: string;
  wasm_blob: Uint8Array;
  source: string | null;
  registered_at: number;
}

interface RawInstanceRow {
  id: string;
  workflow: string;
  version: string;
  wasm_hash: string;
  state: string;
  done: number;
  snapshot_json: string;
  next_timer_ms: number | null;
  next_timer_id: string | null;
  timer_deadlines_json: string | null;
  created_at: number;
  updated_at: number;
}

interface RawEventLogRow {
  seq: number;
  instance_id: string;
  event_name: string;
  args_json: string;
  idempotency_key: string | null;
  status: string;
  result_json: string;
  created_at: number;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function compileSourceToWasm(
  source: string,
  baseDir?: string,
  emitOptions?: EmitWasmOptions,
): Uint8Array {
  const ast = parse(source);
  const resolved = resolveProgramImports(ast, { baseDir });
  const checked = check(resolved);
  const errors = checked.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    throw new Error(`Verin check failed:\n${errors.map((e) => `  - ${e.message}`).join("\n")}`);
  }
  return emitWasm(checked, emitOptions);
}

function computeTimerDeadlines(
  snapshot: Snapshot,
  nowMs: number,
  prevState?: string,
  prevTransitionSeq?: number,
  prevDeadlines?: TimerDeadline[],
  firedTimerId?: string,
): { deadlines: TimerDeadline[]; nextTimerMs: number | null; nextTimerId: string | null } {
  if (snapshot.done || !snapshot.waiting || snapshot.waiting.timers.length === 0) {
    return { deadlines: [], nextTimerMs: null, nextTimerId: null };
  }

  const stayedInState =
    prevState !== undefined &&
    prevState === snapshot.state &&
    prevTransitionSeq === snapshot.transitionSeq;

  const prevById = new Map<string, TimerDeadline>();
  if (stayedInState && prevDeadlines) {
    for (const d of prevDeadlines) prevById.set(d.id, d);
  }

  const deadlines: TimerDeadline[] = [];
  for (const t of snapshot.waiting.timers) {
    const existing = prevById.get(t.id);
    if (stayedInState && existing && t.id !== firedTimerId) {
      deadlines.push(existing);
    } else if (stayedInState && existing && t.id === firedTimerId && t.kind === "after") {
      // One-shot `after` timer already fired in this state without transitioning; do not re-arm.
      continue;
    } else {
      deadlines.push({
        id: t.id,
        kind: t.kind,
        dueAtMs: nowMs + Math.max(0, t.durationMs),
        durationMs: t.durationMs,
      });
    }
  }

  if (deadlines.length === 0) {
    return { deadlines: [], nextTimerMs: null, nextTimerId: null };
  }

  let earliest = deadlines[0];
  for (let i = 1; i < deadlines.length; i++) {
    if (deadlines[i].dueAtMs < earliest.dueAtMs) earliest = deadlines[i];
  }
  return {
    deadlines,
    nextTimerMs: earliest.dueAtMs,
    nextTimerId: earliest.id,
  };
}

function hydrateInstanceRow(row: RawInstanceRow): InstanceRecord {
  const snapshot = JSON.parse(row.snapshot_json) as Snapshot;
  let timers: TimerDeadline[] = [];
  if (row.timer_deadlines_json) {
    try {
      timers = JSON.parse(row.timer_deadlines_json) as TimerDeadline[];
    } catch {
      timers = [];
    }
  }
  return {
    id: row.id,
    workflow: row.workflow,
    version: row.version,
    wasmHash: row.wasm_hash,
    state: row.state,
    done: row.done !== 0,
    snapshot,
    nextTimerMs: row.next_timer_ms ?? null,
    nextTimerId: row.next_timer_id ?? null,
    timers,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateEventLogRow(row: RawEventLogRow): EventLogRecord {
  return {
    seq: row.seq,
    instanceId: row.instance_id,
    eventName: row.event_name,
    args: JSON.parse(row.args_json) as unknown[],
    idempotencyKey: row.idempotency_key ?? null,
    status: row.status as EventLogRecord["status"],
    result: JSON.parse(row.result_json) as StepResult,
    createdAt: row.created_at,
  };
}

/**
 * Zero-dependency durable execution runtime backed by Node 22's built-in `node:sqlite`.
 * Persists compiled WASM workflows, SHA-256 hash-chained snapshots, idempotent event logs,
 * and durable `after`/`every` timers across process restarts and hard crashes.
 */
export class DurableRuntime {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly defaultHostOptions: HostOptions;
  private readonly defaultEmitOptions: EmitWasmOptions;
  private readonly now: () => number;
  private readonly wasmCache = new Map<string, Uint8Array>();
  private timerHandle: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(options: DurableRuntimeOptions = {}) {
    this.dbPath = options.dbPath ?? ":memory:";
    this.defaultHostOptions = options.hostOptions ?? {};
    this.defaultEmitOptions = options.emitOptions ?? {};
    this.now = options.now ?? (() => Date.now());
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (this.dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = FULL;");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workflows (
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        wasm_hash TEXT NOT NULL,
        wasm_blob BLOB NOT NULL,
        source TEXT,
        registered_at INTEGER NOT NULL,
        PRIMARY KEY (name, version)
      );

      CREATE TABLE IF NOT EXISTS instances (
        id TEXT PRIMARY KEY,
        workflow TEXT NOT NULL,
        version TEXT NOT NULL,
        wasm_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        done INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        next_timer_ms INTEGER,
        next_timer_id TEXT,
        timer_deadlines_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_instances_timers
        ON instances (done, next_timer_ms);

      CREATE INDEX IF NOT EXISTS idx_instances_workflow
        ON instances (workflow, done);

      CREATE TABLE IF NOT EXISTS event_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        instance_id TEXT NOT NULL,
        event_name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        idempotency_key TEXT,
        status TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (instance_id, idempotency_key)
      );

      CREATE INDEX IF NOT EXISTS idx_event_log_instance
        ON event_log (instance_id, seq);
    `);
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error("DurableRuntime is closed");
  }

  private inTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure if transaction was already closed
      }
      throw err;
    }
  }

  private mergeHostOptions(override?: HostOptions): HostOptions {
    return override ? { ...this.defaultHostOptions, ...override } : this.defaultHostOptions;
  }

  private loadWasmByHash(wasmHash: string): Uint8Array {
    const cached = this.wasmCache.get(wasmHash);
    if (cached) return cached;
    const row = this.db
      .prepare("SELECT wasm_blob FROM workflows WHERE wasm_hash = ? LIMIT 1")
      .get(wasmHash) as { wasm_blob: Uint8Array } | undefined;
    if (!row) {
      throw new Error(`No registered workflow WASM found for hash '${wasmHash}'`);
    }
    const copy = new Uint8Array(row.wasm_blob);
    this.wasmCache.set(wasmHash, copy);
    return copy;
  }

  private loadWorkflowRow(name: string, version?: string): RawWorkflowRow {
    const row = version
      ? (this.db
          .prepare("SELECT * FROM workflows WHERE name = ? AND version = ?")
          .get(name, version) as RawWorkflowRow | undefined)
      : (this.db
          .prepare("SELECT * FROM workflows WHERE name = ? ORDER BY registered_at DESC LIMIT 1")
          .get(name) as RawWorkflowRow | undefined);
    if (!row) {
      throw new Error(
        version
          ? `Workflow '${name}' version '${version}' is not registered`
          : `Workflow '${name}' is not registered`,
      );
    }
    if (!this.wasmCache.has(row.wasm_hash)) {
      this.wasmCache.set(row.wasm_hash, new Uint8Array(row.wasm_blob));
    }
    return row;
  }

  /**
   * Register (or update) a Verin workflow from source text or compiled WASM bytes.
   */
  register(
    name: string,
    sourceOrWasm: string | Uint8Array,
    options: RegisterWorkflowOptions = {},
  ): WorkflowRecord {
    this.ensureOpen();
    if (!name || !name.trim()) throw new Error("Workflow name must be non-empty");

    const source = typeof sourceOrWasm === "string" ? sourceOrWasm : null;
    const wasmBytes =
      typeof sourceOrWasm === "string"
        ? compileSourceToWasm(sourceOrWasm, options.baseDir, {
            ...this.defaultEmitOptions,
            ...options.emitOptions,
          })
        : new Uint8Array(sourceOrWasm);

    const manifest = readManifest(wasmBytes);
    const version = options.version ?? manifest.version ?? "1.0.0";
    const wasmHash = sha256Hex(wasmBytes);

    let verifyResult: VerifyResult | undefined;
    if (options.verify) {
      verifyResult = verifyWasm(wasmBytes, options.verifyOptions);
      if (!verifyResult.ok) {
        const firstIssue = verifyResult.violation?.message ?? "verification failed";
        throw new Error(`Workflow '${name}@${version}' failed verification: ${firstIssue}`);
      }
    }

    const registeredAt = this.now();
    this.inTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO workflows (name, version, wasm_hash, wasm_blob, source, registered_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(name, version) DO UPDATE SET
             wasm_hash = excluded.wasm_hash,
             wasm_blob = excluded.wasm_blob,
             source = excluded.source,
             registered_at = excluded.registered_at`,
        )
        .run(name, version, wasmHash, wasmBytes, source, registeredAt);
    });

    this.wasmCache.set(wasmHash, wasmBytes);
    return {
      name,
      version,
      wasmHash,
      registeredAt,
      ...(verifyResult ? { verifyResult } : {}),
    };
  }

  listWorkflows(): WorkflowRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT name, version, wasm_hash, registered_at FROM workflows ORDER BY name ASC, registered_at DESC")
      .all() as Array<{ name: string; version: string; wasm_hash: string; registered_at: number }>;
    return rows.map((r) => ({
      name: r.name,
      version: r.version,
      wasmHash: r.wasm_hash,
      registeredAt: r.registered_at,
    }));
  }

  /**
   * Spawn a new durable workflow instance and persist its initial snapshot + timer schedule atomically.
   */
  spawn(
    workflow: string,
    id?: string,
    inputs: Record<string, unknown> = {},
    options: SpawnOptions = {},
  ): DurableStepOutcome {
    this.ensureOpen();
    const instanceId = id && id.trim() ? id.trim() : `${workflow}-${randomUUID().slice(0, 8)}`;
    const nowMs = options.nowMs ?? this.now();

    return this.inTransaction(() => {
      const existing = this.db
        .prepare("SELECT * FROM instances WHERE id = ?")
        .get(instanceId) as RawInstanceRow | undefined;
      if (existing) {
        if (options.idempotent) {
          const record = hydrateInstanceRow(existing);
          const stepResult: StepResult = {
            ok: true,
            snapshot: record.snapshot,
            done: record.done,
            eventuallySatisfied: record.done,
            output: record.snapshot.output,
            emits: [],
            ptyOutput: "",
            fuelUsed: 0,
          };
          return { ok: true, created: false, deduplicated: true, record, stepResult };
        }
        throw new Error(`Instance '${instanceId}' already exists`);
      }

      const wfRow = this.loadWorkflowRow(workflow, options.version);
      const wasmBytes = this.wasmCache.get(wfRow.wasm_hash)!;
      const stepResult = initMachine(wasmBytes, inputs, this.mergeHostOptions(options.hostOptions));
      const snap = stepResult.snapshot;
      const { deadlines, nextTimerMs, nextTimerId } = computeTimerDeadlines(snap, nowMs);

      this.db
        .prepare(
          `INSERT INTO instances (
             id, workflow, version, wasm_hash, state, done, snapshot_json,
             next_timer_ms, next_timer_id, timer_deadlines_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          instanceId,
          wfRow.name,
          wfRow.version,
          wfRow.wasm_hash,
          snap.state,
          snap.done ? 1 : 0,
          JSON.stringify(snap),
          nextTimerMs,
          nextTimerId,
          JSON.stringify(deadlines),
          nowMs,
          nowMs,
        );

      const record: InstanceRecord = {
        id: instanceId,
        workflow: wfRow.name,
        version: wfRow.version,
        wasmHash: wfRow.wasm_hash,
        state: snap.state,
        done: snap.done,
        snapshot: snap,
        nextTimerMs,
        nextTimerId,
        timers: deadlines,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      return { ok: true, created: true, deduplicated: false, record, stepResult };
    });
  }

  /**
   * Deliver an event to a durable instance atomically, with optional idempotency key deduplication.
   */
  send(
    instanceId: string,
    eventName: string,
    args: unknown[] = [],
    options: SendOptions = {},
  ): DurableStepOutcome {
    this.ensureOpen();
    const nowMs = options.nowMs ?? this.now();
    const idemKey = options.idempotencyKey ?? null;

    return this.inTransaction(() => {
      return this.sendInTx(instanceId, eventName, args, idemKey, nowMs, options.hostOptions, undefined);
    });
  }

  private sendInTx(
    instanceId: string,
    eventName: string,
    args: unknown[],
    idemKey: string | null,
    nowMs: number,
    hostOptionsOverride: HostOptions | undefined,
    firedTimerId: string | undefined,
  ): DurableStepOutcome {
    const row = this.db
      .prepare("SELECT * FROM instances WHERE id = ?")
      .get(instanceId) as RawInstanceRow | undefined;
    if (!row) {
      throw new Error(`Instance '${instanceId}' not found`);
    }

    if (idemKey !== null) {
      const prior = this.db
        .prepare("SELECT result_json FROM event_log WHERE instance_id = ? AND idempotency_key = ?")
        .get(instanceId, idemKey) as { result_json: string } | undefined;
      if (prior) {
        const cachedRes = JSON.parse(prior.result_json) as StepResult;
        const record = hydrateInstanceRow(row);
        return {
          ok: cachedRes.ok,
          deduplicated: true,
          record,
          stepResult: cachedRes,
        };
      }
    }

    const prevRecord = hydrateInstanceRow(row);
    const wasmBytes = this.loadWasmByHash(prevRecord.wasmHash);
    const stepResult = stepMachine(
      wasmBytes,
      prevRecord.snapshot,
      { name: eventName, args },
      this.mergeHostOptions(hostOptionsOverride),
    );
    const snap = stepResult.snapshot;
    const { deadlines, nextTimerMs, nextTimerId } = computeTimerDeadlines(
      snap,
      nowMs,
      prevRecord.state,
      prevRecord.snapshot.transitionSeq,
      prevRecord.timers,
      firedTimerId,
    );

    this.db
      .prepare(
        `UPDATE instances
         SET state = ?, done = ?, snapshot_json = ?,
             next_timer_ms = ?, next_timer_id = ?, timer_deadlines_json = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        snap.state,
        snap.done ? 1 : 0,
        JSON.stringify(snap),
        nextTimerMs,
        nextTimerId,
        JSON.stringify(deadlines),
        nowMs,
        instanceId,
      );

    const status = stepResult.ok ? "ok" : "refused";
    this.db
      .prepare(
        `INSERT INTO event_log (
           instance_id, event_name, args_json, idempotency_key, status, result_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        instanceId,
        eventName,
        JSON.stringify(args),
        idemKey,
        status,
        JSON.stringify(stepResult),
        nowMs,
      );

    const record: InstanceRecord = {
      id: instanceId,
      workflow: prevRecord.workflow,
      version: prevRecord.version,
      wasmHash: prevRecord.wasmHash,
      state: snap.state,
      done: snap.done,
      snapshot: snap,
      nextTimerMs,
      nextTimerId,
      timers: deadlines,
      createdAt: prevRecord.createdAt,
      updatedAt: nowMs,
    };

    return { ok: stepResult.ok, deduplicated: false, record, stepResult };
  }

  /**
   * Fire all due `after` and `every` timers whose deadline is `<= nowMs`.
   */
  tick(nowMs?: number, limit = 100): TickResult {
    this.ensureOpen();
    const effectiveNow = nowMs ?? this.now();
    const outcomes: TickOutcomeItem[] = [];

    for (let i = 0; i < limit; i++) {
      const firedOne = this.inTransaction<TickOutcomeItem | null>(() => {
        const dueRow = this.db
          .prepare(
            `SELECT * FROM instances
             WHERE done = 0 AND next_timer_ms IS NOT NULL AND next_timer_ms <= ?
             ORDER BY next_timer_ms ASC
             LIMIT 1`,
          )
          .get(effectiveNow) as RawInstanceRow | undefined;
        if (!dueRow || !dueRow.next_timer_id) return null;

        const timerId = dueRow.next_timer_id;
        const fromState = dueRow.state;
        const outcome = this.sendInTx(
          dueRow.id,
          timerId,
          [],
          null,
          effectiveNow,
          undefined,
          timerId,
        );
        return {
          instanceId: dueRow.id,
          workflow: dueRow.workflow,
          timerId,
          ok: outcome.ok,
          fromState,
          toState: outcome.record.state,
          done: outcome.record.done,
        };
      });

      if (!firedOne) break;
      outcomes.push(firedOne);
    }

    return { fired: outcomes.length, outcomes };
  }

  /**
   * Live-migrate a single running instance to another registered version of its workflow.
   */
  migrate(
    instanceId: string,
    targetVersion: string,
    options: { nowMs?: number; hostOptions?: HostOptions } = {},
  ): DurableStepOutcome {
    this.ensureOpen();
    const nowMs = options.nowMs ?? this.now();

    return this.inTransaction(() => {
      const row = this.db
        .prepare("SELECT * FROM instances WHERE id = ?")
        .get(instanceId) as RawInstanceRow | undefined;
      if (!row) throw new Error(`Instance '${instanceId}' not found`);

      const prevRecord = hydrateInstanceRow(row);
      const wfRow = this.loadWorkflowRow(prevRecord.workflow, targetVersion);
      const newWasm = this.wasmCache.get(wfRow.wasm_hash)!;
      const stepResult = migrateMachine(
        newWasm,
        prevRecord.snapshot,
        this.mergeHostOptions(options.hostOptions),
      );
      const snap = stepResult.snapshot;
      const { deadlines, nextTimerMs, nextTimerId } = computeTimerDeadlines(snap, nowMs);

      this.db
        .prepare(
          `UPDATE instances
           SET version = ?, wasm_hash = ?, state = ?, done = ?, snapshot_json = ?,
               next_timer_ms = ?, next_timer_id = ?, timer_deadlines_json = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          wfRow.version,
          wfRow.wasm_hash,
          snap.state,
          snap.done ? 1 : 0,
          JSON.stringify(snap),
          nextTimerMs,
          nextTimerId,
          JSON.stringify(deadlines),
          nowMs,
          instanceId,
        );

      this.db
        .prepare(
          `INSERT INTO event_log (
             instance_id, event_name, args_json, idempotency_key, status, result_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          instanceId,
          `__migrate__:${prevRecord.version}->${wfRow.version}`,
          "[]",
          null,
          "migrated",
          JSON.stringify(stepResult),
          nowMs,
        );

      const record: InstanceRecord = {
        id: instanceId,
        workflow: prevRecord.workflow,
        version: wfRow.version,
        wasmHash: wfRow.wasm_hash,
        state: snap.state,
        done: snap.done,
        snapshot: snap,
        nextTimerMs,
        nextTimerId,
        timers: deadlines,
        createdAt: prevRecord.createdAt,
        updatedAt: nowMs,
      };
      return { ok: true, deduplicated: false, record, stepResult };
    });
  }

  /**
   * Migrate all active (non-done) instances of `workflow` that are not yet on `targetVersion`.
   */
  migrateAll(
    workflow: string,
    targetVersion: string,
    options: { nowMs?: number; hostOptions?: HostOptions } = {},
  ): { migrated: number; skipped: number; errors: Array<{ id: string; error: string }> } {
    this.ensureOpen();
    const candidates = this.list({ workflow, done: false });
    let migrated = 0;
    let skipped = 0;
    const errors: Array<{ id: string; error: string }> = [];
    for (const inst of candidates) {
      if (inst.version === targetVersion) {
        skipped++;
        continue;
      }
      try {
        this.migrate(inst.id, targetVersion, options);
        migrated++;
      } catch (err) {
        errors.push({ id: inst.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { migrated, skipped, errors };
  }

  /**
   * Cancel an active durable instance, running its current state's `exit` handler and recording a journal entry.
   */
  cancel(
    instanceId: string,
    reason = "cancelled",
    options: { nowMs?: number; hostOptions?: HostOptions } = {},
  ): DurableStepOutcome {
    this.ensureOpen();
    const nowMs = options.nowMs ?? this.now();

    return this.inTransaction(() => {
      const row = this.db
        .prepare("SELECT * FROM instances WHERE id = ?")
        .get(instanceId) as RawInstanceRow | undefined;
      if (!row) throw new Error(`Instance '${instanceId}' not found`);

      const prevRecord = hydrateInstanceRow(row);
      const wasmBytes = this.loadWasmByHash(prevRecord.wasmHash);
      const stepResult = cancelMachine(
        wasmBytes,
        prevRecord.snapshot,
        reason,
        this.mergeHostOptions(options.hostOptions),
      );
      const snap = stepResult.snapshot;

      this.db
        .prepare(
          `UPDATE instances
           SET state = ?, done = 1, snapshot_json = ?,
               next_timer_ms = NULL, next_timer_id = NULL, timer_deadlines_json = '[]',
               updated_at = ?
           WHERE id = ?`,
        )
        .run(snap.state, JSON.stringify(snap), nowMs, instanceId);

      this.db
        .prepare(
          `INSERT INTO event_log (
             instance_id, event_name, args_json, idempotency_key, status, result_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          instanceId,
          "__cancel__",
          JSON.stringify([reason]),
          null,
          "cancelled",
          JSON.stringify(stepResult),
          nowMs,
        );

      const record: InstanceRecord = {
        ...prevRecord,
        state: snap.state,
        done: true,
        snapshot: snap,
        nextTimerMs: null,
        nextTimerId: null,
        timers: [],
        updatedAt: nowMs,
      };
      return { ok: true, deduplicated: false, record, stepResult };
    });
  }

  /**
   * Evaluate a pure `view` function on a persisted instance without mutating state.
   */
  query(instanceId: string, viewName: string, ...args: unknown[]): unknown {
    this.ensureOpen();
    const record = this.get(instanceId);
    if (!record) throw new Error(`Instance '${instanceId}' not found`);
    const wasmBytes = this.loadWasmByHash(record.wasmHash);
    return evalView(wasmBytes, record.snapshot, viewName, args, this.defaultHostOptions);
  }

  /**
   * Evaluate all zero-argument `view` functions on a persisted instance.
   */
  views(instanceId: string): Record<string, unknown> {
    this.ensureOpen();
    const record = this.get(instanceId);
    if (!record) throw new Error(`Instance '${instanceId}' not found`);
    const wasmBytes = this.loadWasmByHash(record.wasmHash);
    return evalViews(wasmBytes, record.snapshot, this.defaultHostOptions);
  }

  get(instanceId: string): InstanceRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare("SELECT * FROM instances WHERE id = ?")
      .get(instanceId) as RawInstanceRow | undefined;
    return row ? hydrateInstanceRow(row) : null;
  }

  list(filter: ListInstancesFilter = {}): InstanceRecord[] {
    this.ensureOpen();
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.workflow !== undefined) {
      clauses.push("workflow = ?");
      params.push(filter.workflow);
    }
    if (filter.state !== undefined) {
      clauses.push("state = ?");
      params.push(filter.state);
    }
    if (filter.done !== undefined) {
      clauses.push("done = ?");
      params.push(filter.done ? 1 : 0);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitClause = filter.limit !== undefined ? `LIMIT ${Math.max(0, Math.floor(filter.limit))}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM instances ${where} ORDER BY updated_at DESC ${limitClause}`)
      .all(...params) as RawInstanceRow[];
    return rows.map(hydrateInstanceRow);
  }

  events(instanceId: string): EventLogRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM event_log WHERE instance_id = ? ORDER BY seq ASC")
      .all(instanceId) as RawEventLogRow[];
    return rows.map(hydrateEventLogRow);
  }

  /**
   * Audit an instance's SHA-256 hash-chained journal and return its full event timeline.
   */
  replay(instanceId: string): ReplayAuditResult {
    this.ensureOpen();
    const record = this.get(instanceId);
    if (!record) throw new Error(`Instance '${instanceId}' not found`);
    const journalVerification = verifyJournal(record.snapshot.journal);
    const events = this.events(instanceId);
    return {
      ok: journalVerification.ok,
      instanceId: record.id,
      workflow: record.workflow,
      version: record.version,
      state: record.state,
      done: record.done,
      journalLength: record.snapshot.journal.length,
      eventLogLength: events.length,
      journalVerification,
      journal: record.snapshot.journal,
      events,
    };
  }

  /**
   * Return the statechart topology (states + directed event/timer edges) for a registered workflow.
   */
  workflowGraph(name: string, version?: string): WorkflowGraph {
    this.ensureOpen();
    const row = this.loadWorkflowRow(name, version);
    const wasmBytes = this.wasmCache.get(row.wasm_hash)!;
    const manifest = readManifest(wasmBytes) as {
      initialState?: string;
      finalStates?: string[];
      states?: Array<{
        name: string;
        isFinal?: boolean;
        events?: string[];
        timers?: Array<{ kind?: string; durationRaw?: string; durationMs?: number }>;
      }>;
    };
    const states: WorkflowGraphState[] = (manifest.states ?? []).map((s) => ({
      name: s.name,
      isFinal: Boolean(s.isFinal),
      events: s.events ?? [],
      timers: (s.timers ?? []).map((t) => `${t.kind ?? "after"} ${t.durationRaw ?? `${t.durationMs ?? 0}ms`}`),
    }));
    const edges: WorkflowGraphEdge[] = [];
    const seenEdge = new Set<string>();
    const addEdge = (from: string, to: string, label: string, kind: "event" | "timer") => {
      if (!from || !to) return;
      const key = `${from}->${to}:${kind}:${label}`;
      if (seenEdge.has(key)) return;
      seenEdge.add(key);
      edges.push({ from, to, label, kind });
    };
    const collectStmtTargets = (stmts: any[] | undefined, out: Set<string>) => {
      if (!stmts) return;
      for (const s of stmts) {
        if (!s || typeof s !== "object") continue;
        if (s.kind === "transition" && typeof s.target === "string") out.add(s.target);
        if (s.kind === "if") {
          collectStmtTargets(s.thenBranch, out);
          collectStmtTargets(s.elseBranch, out);
        } else if (s.kind === "for") {
          collectStmtTargets(s.body, out);
        } else if (s.kind === "match_stmt" && Array.isArray(s.arms)) {
          for (const arm of s.arms) collectStmtTargets(arm.body, out);
        }
      }
    };
    if (row.source) {
      try {
        const checked = check(resolveProgramImports(parse(row.source), {}));
        for (const st of checked.states) {
          for (const h of st.onHandlers) {
            const targets = new Set<string>();
            if (h.target?.state) targets.add(h.target.state);
            collectStmtTargets(h.action, targets);
            if (targets.size === 0) targets.add(st.name);
            for (const to of targets) addEdge(st.name, to, h.event, "event");
          }
          for (const t of st.timers) {
            const targets = new Set<string>();
            if (t.target?.state) targets.add(t.target.state);
            collectStmtTargets(t.action, targets);
            if (targets.size === 0) targets.add(st.name);
            const label = `${t.kind} ${t.durationRaw ?? `${t.durationMs}ms`}`;
            for (const to of targets) addEdge(st.name, to, label, "timer");
          }
        }
      } catch {
        // Fallback to manifest-only nodes if source cannot be re-parsed (e.g. external imports)
      }
    }
    return {
      workflow: row.name,
      version: row.version,
      initialState: manifest.initialState ?? states[0]?.name ?? "",
      finalStates: manifest.finalStates ?? states.filter((s) => s.isFinal).map((s) => s.name),
      states,
      edges,
    };
  }

  /**
   * Audit upgrade compatibility between a registered workflow version and a candidate `.verin` source
   * before deploying a new version (catches removed states, capability escalations, removed invariants).
   */
  diffWorkflow(
    name: string,
    candidateSource: string,
    baseVersion?: string,
  ): {
    workflow: string;
    baseVersion: string;
    compatible: boolean;
    diff: SemanticDiffResult;
    summary: string;
  } {
    this.ensureOpen();
    if (!candidateSource || candidateSource.trim().length === 0) {
      throw new Error("Candidate workflow 'source' must be a non-empty string");
    }
    const row = this.loadWorkflowRow(name, baseVersion);
    const oldWasm = this.wasmCache.get(row.wasm_hash)!;
    const oldManifest = readManifest(oldWasm);
    const resolved = resolveProgramImports(parse(candidateSource), process.cwd());
    const checked = check(resolved);
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    if (errs.length > 0) {
      throw new Error(`Candidate workflow compile failed: ${errs.map((e) => e.message).join("; ")}`);
    }
    const newWasm = emitWasm(checked, this.emitOptions);
    const newManifest = readManifest(newWasm);
    const diff = diffManifests(oldManifest, newManifest);
    const summary = formatSemanticDiff(diff, `${row.name}@${row.version}`, `${row.name}@candidate`);
    return {
      workflow: row.name,
      baseVersion: row.version,
      compatible: diff.compatible,
      diff,
      summary,
    };
  }

  /**
   * Start background polling for due timers. Safe to call repeatedly.
   */
  startTimerLoop(pollMs = 250): void {
    this.ensureOpen();
    if (this.timerHandle !== null) return;
    const interval = Math.max(10, Math.floor(pollMs));
    this.timerHandle = setInterval(() => {
      if (this.closed) return;
      try {
        this.tick();
      } catch {
        // Keep timer loop alive across transient errors
      }
    }, interval);
    this.timerHandle.unref?.();
  }

  stopTimerLoop(): void {
    if (this.timerHandle !== null) {
      clearInterval(this.timerHandle);
      this.timerHandle = null;
    }
  }

  close(): void {
    if (this.closed) return;
    this.stopTimerLoop();
    this.closed = true;
    this.db.close();
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
  });
  res.end(html);
}

function renderWorkerStudioHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Verin Durable Worker Studio</title>
<style>
  :root { --bg:#0b0f17; --card:#131a26; --card2:#192334; --line:#263348; --ink:#e6edf7; --muted:#93a4bd; --accent:#7c6cff; --ok:#22c55e; --warn:#f59e0b; --err:#ef4444; --mono:ui-monospace,SFMono-Regular,Menlo,monospace; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--ink); }
  header { display:flex; align-items:center; justify-content:space-between; padding:1rem 1.5rem; border-bottom:1px solid var(--line); background:var(--card); }
  h1 { margin:0; font-size:1.1rem; letter-spacing:0.01em; display:flex; align-items:center; gap:0.6rem; }
  .pill { font-size:0.74rem; padding:0.18rem 0.55rem; border-radius:999px; background:var(--card2); border:1px solid var(--line); color:var(--muted); font-family:var(--mono); }
  .pill.ok { color:#86efac; border-color:rgba(34,197,94,0.35); background:rgba(34,197,94,0.12); }
  .pill.err { color:#fca5a5; border-color:rgba(239,68,68,0.4); background:rgba(239,68,68,0.14); }
  .pill.active { color:#c4b5fd; border-color:rgba(124,108,255,0.4); background:rgba(124,108,255,0.15); }
  main { display:grid; grid-template-columns:1.15fr 1fr; gap:1rem; padding:1.25rem 1.5rem; max-width:1400px; margin:0 auto; }
  @media (max-width: 960px) { main { grid-template-columns:1fr; } }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:1rem 1.15rem; }
  .card h2 { margin:0 0 0.75rem; font-size:0.95rem; color:var(--muted); text-transform:uppercase; letter-spacing:0.06em; }
  .stats { display:grid; grid-template-columns:repeat(4,1fr); gap:0.65rem; margin-bottom:1rem; }
  .stat { background:var(--card2); border:1px solid var(--line); border-radius:10px; padding:0.65rem 0.8rem; }
  .stat .k { font-size:0.72rem; color:var(--muted); text-transform:uppercase; }
  .stat .v { font-size:1.25rem; font-weight:700; margin-top:0.2rem; font-family:var(--mono); }
  table { width:100%; border-collapse:collapse; font-size:0.85rem; }
  th, td { text-align:left; padding:0.55rem 0.5rem; border-bottom:1px solid var(--line); }
  th { color:var(--muted); font-size:0.74rem; text-transform:uppercase; }
  tr.row { cursor:pointer; }
  tr.row:hover, tr.row.sel { background:var(--card2); }
  input, select, button, textarea { font:inherit; background:var(--bg); color:var(--ink); border:1px solid var(--line); border-radius:8px; padding:0.45rem 0.65rem; font-size:0.84rem; }
  button { background:var(--accent); border-color:var(--accent); color:#fff; font-weight:600; cursor:pointer; }
  button.sec { background:var(--card2); border-color:var(--line); color:var(--ink); }
  button.danger { background:rgba(239,68,68,0.18); border-color:rgba(239,68,68,0.4); color:#fca5a5; }
  .row-flex { display:flex; gap:0.5rem; flex-wrap:wrap; align-items:center; margin-bottom:0.75rem; }
  pre { background:var(--bg); border:1px solid var(--line); border-radius:8px; padding:0.65rem; overflow:auto; font-family:var(--mono); font-size:0.78rem; max-height:220px; margin:0.4rem 0 0.8rem; }
  .timeline { list-style:none; padding:0; margin:0.4rem 0 0; font-family:var(--mono); font-size:0.78rem; }
  .timeline li { padding:0.4rem 0.55rem; border-left:2px solid var(--accent); margin:0 0 0.35rem 0.25rem; background:var(--card2); border-radius:0 6px 6px 0; cursor:pointer; }
  .timeline li.scrub-cur { border-left-color:var(--ok); background:rgba(34,197,94,0.14); }
  .graph-wrap { background:var(--bg); border:1px solid var(--line); border-radius:10px; padding:0.45rem; margin:0.5rem 0 0.75rem; overflow:auto; }
  .graph-wrap svg { width:100%; min-height:170px; display:block; }
  .scrubber { background:var(--card2); border:1px solid var(--line); border-radius:8px; padding:0.55rem 0.7rem; margin:0.45rem 0 0.65rem; }
  .scrubber input[type=range] { width:100%; accent-color:var(--accent); padding:0; border:none; background:transparent; }
  .muted { color:var(--muted); font-size:0.82rem; }
</style>
</head>
<body>
<header>
  <h1>Verin Durable Worker Studio <span id="dbBadge" class="pill">sqlite</span></h1>
  <div class="row-flex" style="margin:0">
    <button class="sec" onclick="doTick()">Tick Timers</button>
    <button class="sec" onclick="refreshAll()">Refresh</button>
  </div>
</header>
<main>
  <section>
    <div class="stats">
      <div class="stat"><div class="k">Workflows</div><div class="v" id="stWf">-</div></div>
      <div class="stat"><div class="k">Instances</div><div class="v" id="stInst">-</div></div>
      <div class="stat"><div class="k">Active</div><div class="v" id="stAct">-</div></div>
      <div class="stat"><div class="k">Status</div><div class="v" style="color:var(--ok)">LIVE</div></div>
    </div>
    <div class="card" style="margin-bottom:1rem">
      <h2>Spawn Durable Instance</h2>
      <div class="row-flex">
        <select id="wfSel"></select>
        <input id="spawnId" placeholder="Optional ID (e.g. ord-1)" style="flex:1" />
        <input id="spawnInputs" placeholder='Inputs JSON (e.g. {})' style="flex:1" />
        <button onclick="doSpawn()">Spawn</button>
      </div>
      <div id="spawnMsg" class="muted"></div>
    </div>
    <div class="card">
      <h2>Durable Instances</h2>
      <div class="row-flex" style="margin-bottom:0.5rem">
        <input id="instSearch" placeholder="Filter by ID, workflow, or state..." style="flex:1" oninput="renderInstances()" />
        <select id="instStatus" onchange="renderInstances()">
          <option value="all">All</option>
          <option value="active">Active</option>
          <option value="done">Done</option>
        </select>
      </div>
      <table>
        <thead><tr><th>ID</th><th>Workflow</th><th>State</th><th>Timer</th></tr></thead>
        <tbody id="instBody"><tr><td colspan="4" class="muted">Loading...</td></tr></tbody>
      </table>
    </div>
  </section>
  <section class="card" id="inspector">
    <h2>Instance Inspector &amp; SHA-256 Audit</h2>
    <div id="inspEmpty" class="muted">Select an instance on the left to send events, evaluate views, or audit its SHA-256 hash-chained journal.</div>
    <div id="inspBody" style="display:none">
      <div class="row-flex">
        <strong id="inspId" style="font-family:var(--mono)"></strong>
        <span id="inspState" class="pill active"></span>
        <span id="inspAudit" class="pill ok"></span>
        <button class="sec" style="margin-left:auto" onclick="exportAudit()">Export JSON</button>
        <button class="danger" onclick="doCancel()">Cancel</button>
      </div>
      <div class="muted">Live Statechart Graph (click an event edge to pre-fill sender)</div>
      <div class="graph-wrap"><svg id="stateGraph" viewBox="0 0 600 190"></svg></div>
      <div class="muted" style="margin-bottom:0.35rem">Send Event (click allowed event or type custom):</div>
      <div id="evChips" class="row-flex"></div>
      <div class="row-flex">
        <input id="evName" placeholder="event name" style="width:130px" />
        <input id="evArgs" placeholder='args JSON e.g. [42]' style="flex:1" />
        <input id="evKey" placeholder="idempotency-key" style="width:140px" />
        <button onclick="doSend()">Send</button>
      </div>
      <div id="evMsg" class="muted" style="margin-bottom:0.5rem"></div>
      <div class="muted">Pure Views</div>
      <pre id="inspViews">{}</pre>
      <div class="row-flex" style="justify-content:space-between;align-items:center">
        <div class="muted">Snapshot Output &amp; Durable Vars</div>
        <label class="muted" style="font-size:0.75rem;cursor:pointer"><input id="showInternalVars" type="checkbox" onchange="renderInspVars()" style="width:auto;margin-right:0.25rem"/>Show internal vars</label>
      </div>
      <pre id="inspVars">{}</pre>
      <div class="muted">Time-Travel Replay &amp; SHA-256 Hash-Chained Journal</div>
      <div class="scrubber" id="scrubBar">
        <div class="row-flex" style="margin-bottom:0.35rem">
          <button class="sec" onclick="scrubDelta(-1)">&larr; Prev</button>
          <button class="sec" onclick="scrubDelta(1)">Next &rarr;</button>
          <button class="sec" onclick="scrubLive()">Live</button>
          <span id="scrubLabel" class="pill active" style="margin-left:auto">LIVE</span>
        </div>
        <input id="scrubSlider" type="range" min="0" max="0" value="0" oninput="onScrub(Number(this.value))" />
        <div id="scrubInfo" class="muted" style="font-family:var(--mono);font-size:0.76rem;margin-top:0.25rem"></div>
      </div>
      <ul id="inspJournal" class="timeline"></ul>
    </div>
  </section>
</main>
<script>
let selectedId = null;
let lastGraph = null;
let lastJournal = [];
let lastRec = null;
let lastViews = {};
let lastAudit = null;
let allInstances = [];
let scrubIdx = null;
async function api(path, opts) {
  const r = await fetch(path, opts);
  const body = await r.json();
  return { status: r.status, body };
}
function renderStateGraph(graph, activeState, journal) {
  const svg = document.getElementById('stateGraph');
  if (!graph || !graph.states || !graph.states.length) { svg.innerHTML = ''; return; }
  const states = graph.states;
  const edges = graph.edges || [];
  const depth = {};
  const q = [];
  if (graph.initialState) { depth[graph.initialState] = 0; q.push(graph.initialState); }
  while (q.length) {
    const u = q.shift();
    for (const e of edges) {
      if (e.from === u && depth[e.to] === undefined) {
        depth[e.to] = depth[u] + 1;
        q.push(e.to);
      }
    }
  }
  const cols = {};
  for (const s of states) {
    const d = depth[s.name] !== undefined ? depth[s.name] : Object.keys(cols).length;
    if (!cols[d]) cols[d] = [];
    cols[d].push(s);
  }
  const colKeys = Object.keys(cols).map(Number).sort((a, b) => a - b);
  const maxRows = Math.max(1, ...colKeys.map(k => cols[k].length));
  const colW = 165, rowH = 74, padX = 75, padY = 48;
  const W = Math.max(520, colKeys.length * colW + padX);
  const H = Math.max(170, maxRows * rowH + padY);
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
  const pos = {};
  colKeys.forEach((ck, ci) => {
    const list = cols[ck];
    const startY = (H - (list.length - 1) * rowH) / 2;
    list.forEach((s, ri) => { pos[s.name] = { x: padX + ci * colW, y: startY + ri * rowH, isFinal: s.isFinal }; });
  });
  const traversed = new Set();
  for (const j of (journal || [])) {
    if (j.fromState && j.toState) traversed.add(j.fromState + '->' + j.toState);
  }
  let out = '<defs>' +
    '<marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" fill="#64748b"/></marker>' +
    '<marker id="arrOk" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" fill="#22c55e"/></marker>' +
    '</defs>';
  edges.forEach((e, idx) => {
    const p1 = pos[e.from], p2 = pos[e.to];
    if (!p1 || !p2) return;
    const isHit = traversed.has(e.from + '->' + e.to);
    const stroke = isHit ? '#22c55e' : (e.kind === 'timer' ? '#f59e0b' : '#475569');
    const marker = isHit ? 'url(#arrOk)' : 'url(#arr)';
    const clickAttr = e.kind === 'event' ? ' style="cursor:pointer" onclick="document.getElementById(\\'evName\\').value=' + JSON.stringify(e.label).replace(/"/g, '&quot;') + '"' : '';
    if (e.from === e.to) {
      out += '<path d="M' + (p1.x - 18) + ',' + (p1.y - 20) + ' C' + (p1.x - 35) + ',' + (p1.y - 54) + ' ' + (p1.x + 35) + ',' + (p1.y - 54) + ' ' + (p1.x + 18) + ',' + (p1.y - 20) + '" fill="none" stroke="' + stroke + '" stroke-width="1.6" marker-end="' + marker + '"/>';
      out += '<text x="' + p1.x + '" y="' + (p1.y - 44) + '" text-anchor="middle" fill="' + (isHit ? '#86efac' : '#93a4bd') + '" font-size="10" font-family="ui-monospace,monospace"' + clickAttr + '>' + e.label + '</text>';
    } else {
      const dx = p2.x - p1.x, dy = p2.y - p1.y;
      const dist = Math.hypot(dx, dy) || 1;
      const x1 = p1.x + (dx / dist) * 44, y1 = p1.y + (dy / dist) * 20;
      const x2 = p2.x - (dx / dist) * 48, y2 = p2.y - (dy / dist) * 22;
      const bend = (idx % 2 === 0 ? -14 : 14);
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2 + bend;
      out += '<path d="M' + x1.toFixed(1) + ',' + y1.toFixed(1) + ' Q' + mx.toFixed(1) + ',' + my.toFixed(1) + ' ' + x2.toFixed(1) + ',' + y2.toFixed(1) + '" fill="none" stroke="' + stroke + '" stroke-width="' + (isHit ? '2.2' : '1.5') + '" marker-end="' + marker + '"/>';
      out += '<text x="' + mx.toFixed(1) + '" y="' + (my - 4).toFixed(1) + '" text-anchor="middle" fill="' + (isHit ? '#86efac' : '#cbd5e1') + '" font-size="10" font-family="ui-monospace,monospace"' + clickAttr + '>' + e.label + '</text>';
    }
  });
  for (const s of states) {
    const p = pos[s.name];
    const isAct = s.name === activeState;
    const fill = isAct ? 'rgba(34,197,94,0.22)' : '#192334';
    const stroke = isAct ? '#22c55e' : (s.isFinal ? '#7c6cff' : '#334155');
    out += '<g>';
    if (s.isFinal) {
      out += '<rect x="' + (p.x - 48) + '" y="' + (p.y - 23) + '" width="96" height="46" rx="12" fill="none" stroke="' + stroke + '" stroke-width="1.2" stroke-dasharray="3,2"/>';
    }
    out += '<rect x="' + (p.x - 44) + '" y="' + (p.y - 19) + '" width="88" height="38" rx="9" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + (isAct ? '2.4' : '1.5') + '"/>';
    out += '<text x="' + p.x + '" y="' + (p.y + 4) + '" text-anchor="middle" fill="' + (isAct ? '#86efac' : '#e6edf7') + '" font-size="11.5" font-weight="' + (isAct ? '700' : '500') + '" font-family="ui-monospace,monospace">' + s.name + '</text>';
    out += '</g>';
  }
  svg.innerHTML = out;
}
function applyScrubView() {
  if (!lastRec) return;
  const maxIdx = Math.max(0, lastJournal.length - 1);
  const slider = document.getElementById('scrubSlider');
  slider.max = String(maxIdx);
  const effectiveIdx = scrubIdx === null ? maxIdx : Math.min(scrubIdx, maxIdx);
  slider.value = String(effectiveIdx);
  const isLive = scrubIdx === null || effectiveIdx === maxIdx;
  const lbl = document.getElementById('scrubLabel');
  lbl.textContent = isLive ? 'LIVE (#' + (lastJournal[effectiveIdx]?.seq ?? 0) + ')' : 'TIME-TRAVEL STEP ' + (effectiveIdx + 1) + '/' + lastJournal.length;
  lbl.className = isLive ? 'pill ok' : 'pill active';
  const entry = lastJournal[effectiveIdx];
  const shownState = entry ? (entry.toState || entry.fromState || lastRec.state) : lastRec.state;
  const shownJournal = lastJournal.slice(0, effectiveIdx + 1);
  document.getElementById('scrubInfo').textContent = entry
    ? ('#' + entry.seq + ' [' + entry.kind + '] ' + (entry.fromState || '') + (entry.toState ? ' -> ' + entry.toState : '') + (entry.event ? ' on ' + entry.event : '') + ' | sha256:' + String(entry.hash || '').slice(0, 16))
    : 'No journal entries yet.';
  renderStateGraph(lastGraph, shownState, shownJournal);
  document.getElementById('inspJournal').innerHTML = lastJournal.map((j, idx) =>
    '<li class="' + (idx === effectiveIdx ? 'scrub-cur' : '') + '" onclick="onScrub(' + idx + ')">#' + j.seq + ' <strong>' + j.kind + '</strong> ' + (j.fromState || '') + (j.toState ? ' &rarr; ' + j.toState : '') +
    (j.event ? ' [' + j.event + ']' : '') + ' <span class="muted">(' + String(j.hash || '').slice(0, 12) + ')</span></li>'
  ).join('');
}
function onScrub(idx) { scrubIdx = idx; applyScrubView(); }
function scrubDelta(d) {
  if (!lastJournal.length) return;
  const cur = scrubIdx === null ? lastJournal.length - 1 : scrubIdx;
  scrubIdx = Math.max(0, Math.min(lastJournal.length - 1, cur + d));
  applyScrubView();
}
function scrubLive() { scrubIdx = null; applyScrubView(); }
async function refreshAll() {
  const [h, w, inst] = await Promise.all([api('/health'), api('/workflows'), api('/instances')]);
  document.getElementById('dbBadge').textContent = h.body.dbPath || 'sqlite';
  document.getElementById('stWf').textContent = h.body.workflows ?? 0;
  document.getElementById('stInst').textContent = h.body.instances ?? 0;
  document.getElementById('stAct').textContent = h.body.activeInstances ?? 0;
  const sel = document.getElementById('wfSel');
  const prev = sel.value;
  sel.innerHTML = (w.body.workflows || []).map(x => '<option value="' + x.name + '">' + x.name + '@' + x.version + '</option>').join('');
  if (prev) sel.value = prev;
  allInstances = inst.body.instances || [];
  renderInstances();
  if (selectedId) await loadInspector(selectedId);
}
function renderInstances() {
  const q = (document.getElementById('instSearch')?.value || '').trim().toLowerCase();
  const st = document.getElementById('instStatus')?.value || 'all';
  const rows = allInstances.filter(i => {
    if (st === 'active' && i.done) return false;
    if (st === 'done' && !i.done) return false;
    if (!q) return true;
    return (i.id + ' ' + i.workflow + '@' + i.version + ' ' + i.state).toLowerCase().includes(q);
  });
  const tbody = document.getElementById('instBody');
  tbody.innerHTML = rows.length ? rows.map(i => {
    const t = i.nextTimerMs ? new Date(i.nextTimerMs).toLocaleTimeString() : '-';
    const cls = i.id === selectedId ? 'row sel' : 'row';
    const badge = i.done ? 'pill ok' : 'pill active';
    return '<tr class="' + cls + '" onclick="selectInst(' + JSON.stringify(i.id) + ')">' +
      '<td style="font-family:var(--mono)">' + i.id + '</td>' +
      '<td>' + i.workflow + '@' + i.version + '</td>' +
      '<td><span class="' + badge + '">' + i.state + '</span></td>' +
      '<td style="font-family:var(--mono);font-size:0.78rem">' + t + '</td></tr>';
  }).join('') : '<tr><td colspan="4" class="muted">' + (allInstances.length ? 'No matching instances.' : 'No instances yet. Spawn one above.') + '</td></tr>';
}
function exportAudit() {
  if (!lastRec) return;
  const bundle = {
    exportedAt: new Date().toISOString(),
    instance: lastRec,
    audit: lastAudit,
    views: lastViews,
    graph: lastGraph,
  };
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = String(lastRec.id || 'instance') + '-audit.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
function isInternalStudioVar(k) {
  return k.startsWith('__scxml_') || k.startsWith('__shist_') || k.startsWith('__dhist_') ||
    k.startsWith('__sc_') || k.startsWith('__par_') || k.startsWith('__rep_') ||
    k.startsWith('__retry_') || k === '__prev__' || k === '__tless_tr';
}
function renderInspVars() {
  if (!lastRec) return;
  const showAll = Boolean(document.getElementById('showInternalVars')?.checked);
  const rawVars = (lastRec.snapshot && lastRec.snapshot.rootVars) || {};
  const vars = showAll ? rawVars : Object.fromEntries(Object.entries(rawVars).filter(([k]) => !isInternalStudioVar(k)));
  document.getElementById('inspVars').textContent = JSON.stringify({
    output: lastRec.snapshot.output,
    rootVars: vars,
    timers: lastRec.timers,
  }, null, 2);
}
async function selectInst(id) { selectedId = id; scrubIdx = null; await refreshAll(); }
async function loadInspector(id) {
  const [rec, rep, vws] = await Promise.all([
    api('/instances/' + encodeURIComponent(id)),
    api('/instances/' + encodeURIComponent(id) + '/replay'),
    api('/instances/' + encodeURIComponent(id) + '/views'),
  ]);
  if (rec.status !== 200) return;
  const g = await api('/workflows/' + encodeURIComponent(rec.body.workflow) + '/graph?version=' + encodeURIComponent(rec.body.version));
  lastRec = rec.body;
  lastAudit = rep.body;
  lastViews = vws.body.views || {};
  lastJournal = rep.body.journal || [];
  lastGraph = g.status === 200 ? g.body : null;
  document.getElementById('inspEmpty').style.display = 'none';
  document.getElementById('inspBody').style.display = 'block';
  document.getElementById('inspId').textContent = rec.body.id + ' (' + rec.body.workflow + '@' + rec.body.version + ')';
  const st = document.getElementById('inspState');
  st.textContent = rec.body.state + (rec.body.done ? ' (final)' : '');
  st.className = rec.body.done ? 'pill ok' : 'pill active';
  const au = document.getElementById('inspAudit');
  au.textContent = rep.body.ok ? 'SHA-256 VERIFIED (' + rep.body.journalLength + ')' : 'TAMPERED';
  au.className = rep.body.ok ? 'pill ok' : 'pill err';
  const allowed = (rec.body.snapshot && rec.body.snapshot.waiting && rec.body.snapshot.waiting.events) || [];
  document.getElementById('evChips').innerHTML = allowed.map(ev =>
    '<button class="sec" onclick="document.getElementById(\\'evName\\').value=' + JSON.stringify(ev) + '">' + ev + '</button>'
  ).join('');
  document.getElementById('inspViews').textContent = JSON.stringify(vws.body.views || {}, null, 2);
  renderInspVars();
  applyScrubView();
}
async function doSpawn() {
  const workflow = document.getElementById('wfSel').value;
  const id = document.getElementById('spawnId').value.trim() || undefined;
  let inputs = {};
  const raw = document.getElementById('spawnInputs').value.trim();
  if (raw) inputs = JSON.parse(raw);
  const r = await api('/instances', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workflow, id, inputs }) });
  document.getElementById('spawnMsg').textContent = r.status < 300 ? 'Spawned ' + r.body.record.id : ('Error: ' + r.body.error);
  if (r.status < 300) selectedId = r.body.record.id;
  await refreshAll();
}
async function doSend() {
  if (!selectedId) return;
  const event = document.getElementById('evName').value.trim();
  const rawArgs = document.getElementById('evArgs').value.trim();
  const args = rawArgs ? JSON.parse(rawArgs) : [];
  const idempotencyKey = document.getElementById('evKey').value.trim() || undefined;
  const r = await api('/instances/' + encodeURIComponent(selectedId) + '/events', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event, args, idempotencyKey })
  });
  document.getElementById('evMsg').textContent = r.body.ok ? ('Delivered ' + event + (r.body.deduplicated ? ' (deduplicated)' : '')) : ('Refused: ' + (r.body.stepResult?.refused?.reason || r.body.error));
  await refreshAll();
}
async function doCancel() {
  if (!selectedId) return;
  await api('/instances/' + encodeURIComponent(selectedId) + '/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'studio_cancel' }) });
  await refreshAll();
}
async function doTick() {
  await api('/tick', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  await refreshAll();
}
refreshAll();
setInterval(refreshAll, 3000);
</script>
</body>
</html>`;
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Request body exceeded ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {});
      } catch {
        reject(new Error("Invalid JSON request body"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Start a zero-dependency HTTP API server + durable timer loop for a `DurableRuntime`.
 */
export function startWorkerHttpServer(
  runtime: DurableRuntime,
  options: WorkerHttpServerOptions = {},
): Promise<WorkerHttpServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8090;
  const pollMs = options.pollMs ?? 250;
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;

  const server = createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url ?? "/", `http://${host}:${port}`);
      const method = (req.method ?? "GET").toUpperCase();
      const pathname = urlObj.pathname.replace(/\/+$/, "") || "/";

      if (method === "GET" && pathname === "/") {
        sendHtml(res, 200, renderWorkerStudioHtml());
        return;
      }

      if (method === "GET" && pathname === "/health") {
        const workflows = runtime.listWorkflows();
        const all = runtime.list();
        const active = all.filter((i) => !i.done).length;
        sendJson(res, 200, {
          ok: true,
          dbPath: runtime.dbPath,
          workflows: workflows.length,
          instances: all.length,
          activeInstances: active,
        });
        return;
      }

      if (method === "GET" && pathname === "/workflows") {
        sendJson(res, 200, { workflows: runtime.listWorkflows() });
        return;
      }

      const wfGraphMatch = pathname.match(/^\/workflows\/([^/]+)\/graph$/);
      if (method === "GET" && wfGraphMatch) {
        const wfName = decodeURIComponent(wfGraphMatch[1]);
        const ver = urlObj.searchParams.get("version") ?? undefined;
        sendJson(res, 200, runtime.workflowGraph(wfName, ver));
        return;
      }

      const wfDiffMatch = pathname.match(/^\/workflows\/([^/]+)\/diff$/);
      if (method === "POST" && wfDiffMatch) {
        const wfName = decodeURIComponent(wfDiffMatch[1]);
        const body = await readJsonBody(req, maxBodyBytes);
        const candidateSource = String(body.source ?? "");
        const baseVer = typeof body.version === "string" ? body.version : (urlObj.searchParams.get("version") ?? undefined);
        const result = runtime.diffWorkflow(wfName, candidateSource, baseVer);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && pathname === "/workflows") {
        const body = await readJsonBody(req, maxBodyBytes);
        const name = String(body.name ?? "");
        const source = String(body.source ?? "");
        const record = runtime.register(name, source, {
          version: typeof body.version === "string" ? body.version : undefined,
          verify: Boolean(body.verify),
        });
        sendJson(res, 201, record);
        return;
      }

      if (method === "GET" && pathname === "/instances") {
        const doneParam = urlObj.searchParams.get("done");
        const limitParam = urlObj.searchParams.get("limit");
        const instances = runtime.list({
          workflow: urlObj.searchParams.get("workflow") ?? undefined,
          state: urlObj.searchParams.get("state") ?? undefined,
          done: doneParam === "true" ? true : doneParam === "false" ? false : undefined,
          limit: limitParam ? Number(limitParam) : undefined,
        });
        sendJson(res, 200, { instances });
        return;
      }

      if (method === "POST" && pathname === "/instances") {
        const body = await readJsonBody(req, maxBodyBytes);
        const workflow = String(body.workflow ?? "");
        const id = typeof body.id === "string" ? body.id : undefined;
        const inputs =
          body.inputs && typeof body.inputs === "object"
            ? (body.inputs as Record<string, unknown>)
            : {};
        const outcome = runtime.spawn(workflow, id, inputs, {
          version: typeof body.version === "string" ? body.version : undefined,
          idempotent: Boolean(body.idempotent),
        });
        sendJson(res, outcome.created ? 201 : 200, outcome);
        return;
      }

      if (method === "POST" && pathname === "/tick") {
        const body = await readJsonBody(req, maxBodyBytes);
        const nowMs = typeof body.nowMs === "number" ? body.nowMs : undefined;
        const result = runtime.tick(nowMs);
        sendJson(res, 200, result);
        return;
      }

      const instMatch = pathname.match(/^\/instances\/([^/]+)(?:\/(.+))?$/);
      if (instMatch) {
        const instId = decodeURIComponent(instMatch[1]);
        const tail = instMatch[2] ?? "";

        if (method === "GET" && tail === "") {
          const rec = runtime.get(instId);
          if (!rec) {
            sendJson(res, 404, { error: `Instance '${instId}' not found` });
            return;
          }
          sendJson(res, 200, rec);
          return;
        }

        if (method === "POST" && tail === "events") {
          const body = await readJsonBody(req, maxBodyBytes);
          const event = String(body.event ?? "");
          const args = Array.isArray(body.args) ? body.args : [];
          const idempotencyKey =
            typeof body.idempotencyKey === "string"
              ? body.idempotencyKey
              : typeof req.headers["idempotency-key"] === "string"
                ? req.headers["idempotency-key"]
                : undefined;
          const outcome = runtime.send(instId, event, args, { idempotencyKey });
          sendJson(res, outcome.ok ? 200 : 409, outcome);
          return;
        }

        if (method === "POST" && tail === "migrate") {
          const body = await readJsonBody(req, maxBodyBytes);
          const version = String(body.version ?? "");
          const outcome = runtime.migrate(instId, version);
          sendJson(res, 200, outcome);
          return;
        }

        if (method === "POST" && tail === "cancel") {
          const body = await readJsonBody(req, maxBodyBytes);
          const reason = typeof body.reason === "string" ? body.reason : "cancelled";
          const outcome = runtime.cancel(instId, reason);
          sendJson(res, 200, outcome);
          return;
        }

        if (method === "GET" && tail === "replay") {
          const audit = runtime.replay(instId);
          sendJson(res, audit.ok ? 200 : 422, audit);
          return;
        }

        if (method === "GET" && tail === "views") {
          const views = runtime.views(instId);
          sendJson(res, 200, { instanceId: instId, views });
          return;
        }

        if (method === "GET" && tail.startsWith("views/")) {
          const viewName = decodeURIComponent(tail.slice("views/".length));
          const argsParam = urlObj.searchParams.get("args");
          const viewArgs = argsParam ? (JSON.parse(argsParam) as unknown[]) : [];
          const value = runtime.query(instId, viewName, ...(Array.isArray(viewArgs) ? viewArgs : []));
          sendJson(res, 200, { instanceId: instId, view: viewName, value });
          return;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes("not found") ? 404 : msg.includes("already exists") ? 409 : 400;
      sendJson(res, status, { error: msg });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      if (pollMs > 0) runtime.startTimerLoop(pollMs);
      resolve({
        url: `http://${host}:${boundPort}`,
        host,
        port: boundPort,
        server,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            runtime.stopTimerLoop();
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}
