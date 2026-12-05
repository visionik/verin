import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { resolve, relative, join, basename } from "node:path";
import type { NodeCapAttenuation } from "./ast.ts";
import { runShellSync } from "./shell-worker.ts";
import { isWasmWorkerPoolAvailable, runWasmPoolSync } from "./wasm-pool.ts";
import type { CapabilityManifest, StateManifestEntry } from "./checker.ts";
import { decodeFrame, encodeFrame, parseWithGrammar, type CompiledGrammar, type FrameSpec } from "./codec.ts";
import {
  createFileReadStream,
  streamBatch,
  streamChunks,
  streamDecodeFrames,
  streamEncodeFrames,
  streamGunzip,
  streamGzip,
  StreamHandle,
  streamLines,
  streamNdjson,
  streamParseGrammar,
  StreamTap,
  toStream,
  writeStreamToFile,
} from "./stream.ts";
import {
  newSpanId,
  newTraceId,
  scrubAttributes,
  type OtelSpan,
  type TelemetrySink,
} from "./otel.ts";
import { BIN_OP_CODES, UN_OP_CODES, type ExecutionMode, type FuelMeteringMode } from "./wasm-emit.ts";
import { createWasmRtMachine, readWasmRtMeta } from "./wasm-rt.ts";
import {
  arrBsearch,
  arrHeapPop,
  arrHeapPush,
  bytesBase64Decode,
  bytesBase64Encode,
  bytesCmp,
  bytesCopy,
  bytesCount,
  bytesCrc32,
  bytesCrc32c,
  bytesEnds,
  bytesEq,
  bytesFind,
  bytesFindAny,
  bytesFindBytes,
  bytesFindLast,
  bytesHexDecode,
  bytesHexEncode,
  bytesStarts,
  bytesUtf8Valid,
  bytesXor,
  bytesXxhash32,
  bytesXxhash64Hex,
  cryptoAeadOpen,
  cryptoAeadSeal,
  cryptoBlake3Bytes,
  cryptoBlake3Hex,
  cryptoEd25519Keygen,
  cryptoEd25519Sign,
  cryptoEd25519Verify,
  cryptoEqBytes,
  cryptoHkdfSha256,
  cryptoHmacSha256Hex,
  cryptoHmacSha512Hex,
  cryptoScrypt,
  cryptoSha256Bytes,
  cryptoSha512Bytes,
  cryptoSha512Hex,
  cryptoX25519Keygen,
  cryptoX25519Shared,
  encodeUleb128,
  encodeZigzag,
  globMatch,
  ipCidrHas,
  ipIsLoopback,
  ipIsPrivate,
  ipParse,
  pathBase,
  pathDir,
  pathExt,
  pathJoin,
  pathNorm,
  VerinBitSetObj,
  VerinMapObj,
  toBytes,
  u8IsAlnum,
  u8IsAlpha,
  u8IsAscii,
  u8IsDigit,
  u8IsHex,
  u8IsWs,
} from "./s2-stdlib.ts";
import {
  fsAppend,
  fsGlob,
  fsMkdir,
  fsRemove,
  fsStatInfo,
  gitExec,
  gitLog,
  gitStatus,
  KvStore,
  parseCsv,
  SeededRng,
  SqlHandle,
  syncWebRequest,
  webGetStream,
  type WebMockResponse,
  type WebPolicy,
} from "./stdlib.ts";

export interface FlagProvider {
  evaluate(key: string, defaultValue: unknown, context: Record<string, unknown>): unknown;
}

export interface ShMockRule {
  ok: boolean;
  code?: number;
  stdout?: string;
  stderr?: string;
}

export interface EmbeddedManifest extends CapabilityManifest {
  eventIds: Record<string, number>;
  machineWasms?: Record<string, string>;
  numericRootGlobals?: string[];
  durableTbufGlobals?: Array<{ name: string; elemKind: number; elemSize: number }>;
  mode?: ExecutionMode;
  fuelMetering?: FuelMeteringMode;
  heapBase?: number;
  structs?: Array<{ name: string; fields: string[]; fieldKinds?: Array<"f" | "b" | "h">; fieldOffsets?: number[] }>;
}

export interface EmittedEvent {
  port: string;
  args: unknown[];
}

export interface JournalEntry {
  seq: number;
  kind: "init" | "transition" | "refusal" | "finish" | "cancel" | "postpone" | "flag_exposure" | "migrate";
  fromState?: string;
  toState?: string;
  event?: string;
  reason?: string;
  allowedEvents?: string[];
  flagKey?: string;
  flagValue?: unknown;
  prevHash: string;
  hash: string;
}

export interface Snapshot {
  version: string;
  wasmHash: string;
  traceId: string;
  parentSpanId?: string;
  state: string;
  stateArgs: Record<string, unknown>;
  inputs: Record<string, unknown>;
  rootVars: Record<string, unknown>;
  stateVars: Record<string, unknown>;
  pinnedFlags: Record<string, unknown>;
  postponed: StepEvent[];
  done: boolean;
  output?: unknown;
  waiting?: {
    events: string[];
    timers: Array<{
      id: string;
      kind: "after" | "every";
      durationMs: number;
      baseDurationMs?: number;
      durationRaw: string;
      attempt?: number;
    }>;
  };
  transitionSeq: number;
  journal: JournalEntry[];
}

export interface StepEvent {
  name: string;
  args?: unknown[];
}

export interface StepResult {
  ok: boolean;
  refused?: {
    event: string;
    state: string;
    reason: string;
    allowedEvents: string[];
  };
  snapshot: Snapshot;
  done: boolean;
  eventuallySatisfied: boolean;
  output?: unknown;
  views?: Record<string, unknown>;
  emits: EmittedEvent[];
  ptyOutput: string;
  fuelUsed: number;
}

export interface FastStepResult {
  ok: boolean;
  state: string;
  done: boolean;
  emits: EmittedEvent[];
  refused?: StepResult["refused"];
}

export interface HostOptions {
  cwd?: string;
  /** Command-line arguments exposed to `use os` via `os.args()` (excluding program name). */
  args?: string[];
  /** Program name/path exposed via `os.exe()` (default: `"verin"`). */
  exe?: string;
  /** Explicit allowlisted environment variables exposed via `os.env(key)` (never leaks host `process.env` by default). */
  env?: Record<string, string>;
  allow?: string[];
  /** Enforce monotonic read-only filesystem mode (`caps(fs: "ro")`) at the outermost host boundary. */
  fsReadOnly?: boolean;
  /** Declarative per-node capability attenuation (from `flow` `under caps(sh: ..., fs: ..., web: ..., net: ...)`). */
  capAttenuation?: NodeCapAttenuation;
  /** Maximum bytes retained for subprocess stderr circular tail buffer (default: 16384 or VERIN_STDERR_TAIL_BYTES). */
  stderrTailBytes?: number;
  /** Grace period in ms between SIGTERM and SIGKILL when cancelling/timing out a subprocess group (default: 2000 or VERIN_KILL_GRACE_MS). */
  killGraceMs?: number;
  /** Optional shared Int32Array(1) backed by SharedArrayBuffer; setting index 0 to non-zero cancels in-flight subprocesses. */
  cancelFlag?: Int32Array;
  /** Enable real Node `worker_threads` parallel execution for `parallel`, `race`, and `| parallel(...)` (default: `true` in Node). */
  parallelWorkers?: boolean;
  /** Optional absolute epoch-ms deadline inherited by worker-thread WASM thunks from an enclosing `within`/`budget(time:)`. */
  deadlineEpochMs?: number;
  /** Read-only virtual files overlaid before disk lookup in `fs.read` (respects `caps(fs: "none")`). */
  virtualFiles?: Record<string, string | (() => string)>;
  /** Optional read-only live runtime telemetry callback exposed to StateScript via `host.stats()`. */
  statsProvider?: () => Record<string, unknown>;
  /** Execution mode preset: `"safe"` (default), `"fast"`, or `"raw"` (zero fuel/invariants/journal). Individual switches below override the preset. */
  mode?: ExecutionMode;
  fuelLimit?: number;
  onPtyWrite?: (chunk: string) => void;
  texts?: Record<string, string>;
  secrets?: Record<string, string>;
  flags?: FlagProvider | Record<string, unknown>;
  flagContext?: Record<string, unknown>;
  telemetry?: TelemetrySink;
  shMocks?: Record<string, ShMockRule | ShMockRule[]>;
  seed?: number | string;
  /** Run `invariant` / `ensure` checks after every step. Defaults to `true` in `safe` mode, `false` in `fast` mode. */
  checkInvariants?: boolean;
  /** Record SHA-256 hash-chained journal entries. Defaults to `true` in `safe` mode, `false` in `fast` mode. */
  recordJournal?: boolean;
  /** Defer syncing numeric WASM globals and `waiting` metadata into `snapshot` until `getSnapshot()` or transition. Defaults to `false` in `safe` mode, `true` in `fast` mode. */
  lazySnapshots?: boolean;
  /** SSRF egress policy for `use web` (`allowHosts`, `allowPrivate`, `timeoutMs`). */
  webPolicy?: WebPolicy;
  /** Deterministic HTTP mocks for `use web` in tests (`"GET https://..."` or `"https://..."`). */
  webMocks?: Record<string, WebMockResponse>;
  /** SQLite file path for `use sql` (defaults to in-memory `":memory:"`). */
  sqlPath?: string;
  /** Shared `SqlHandle` instance across calls/connections. */
  sqlHandle?: SqlHandle;
  /** Optional SQLite file path or backing Map for `use kv`. */
  kvPath?: string;
  kvStore?: Map<string, unknown>;
  /** Virtual clock override (epoch ms) for deterministic `use clock`. */
  clockNow?: () => number;
  /** Implementations for declared `host fn` platform callbacks (Roc-style hosted functions). */
  hostFns?: Record<string, (...args: any[]) => unknown>;
}

export interface LiveMachine {
  readonly manifest: EmbeddedManifest;
  readonly snapshot: Snapshot;
  readonly initialResult: StepResult;
  readonly eventIds: Record<string, number>;
  readonly rawExports: WebAssembly.Exports;
  step(event: StepEvent): StepResult;
  stepFast(eventName: string, args?: unknown[]): FastStepResult;
  /** Zero-allocation raw event step (no result object, no journal, no invariant checks, integer eventId). */
  stepRaw(eventId: number, a0?: unknown, a1?: unknown, a2?: unknown): boolean;
  view(name: string, ...args: unknown[]): unknown;
  /** Returns a direct bound view function with zero per-call name lookup or fuel bookkeeping. */
  rawView(name: string): (...args: unknown[]) => unknown;
  views(): Record<string, unknown>;
  getSnapshot(): Snapshot;
}

export class InvariantViolationError extends Error {
  invariantIndex: number;
  state: string;
  constructor(invariantIndex: number | string, state: string) {
    super(
      typeof invariantIndex === "string"
        ? invariantIndex
        : `Invariant #${invariantIndex + 1} violated in state '${state}'`,
    );
    this.invariantIndex = typeof invariantIndex === "number" ? invariantIndex : -1;
    this.state = typeof state === "string" ? state : "";
  }
}

class SecretHandle {
  readonly keyName: string;
  private readonly rawValue: string;
  constructor(keyName: string, rawValue: string) {
    this.keyName = keyName;
    this.rawValue = rawValue;
  }
  revealForAuthorizedSink(): string {
    return this.rawValue;
  }
  toString(): string {
    throw new Error(`Secret '${this.keyName}' cannot be inspected or converted to string`);
  }
  toJSON(): string {
    throw new Error(`Secret '${this.keyName}' cannot be serialized`);
  }
}

interface WasmExports {
  memory: WebAssembly.Memory;
  init_machine: () => void;
  enter_state: (stateId: number) => void;
  exit_state: (stateId: number) => void;
  handle_event: (stateId: number, eventId: number) => number;
  check_invariants: () => number;
  check_eventually?: () => number;
  migrate_state?: (fromIdx: number) => void;
  eval_view?: (viewIdx: number, argsHandle: number) => number;
}

interface CachedWasmModule {
  mod: WebAssembly.Module;
  manifest: EmbeddedManifest;
  wasmHash: string;
}

const compiledModuleCache = new WeakMap<Uint8Array, CachedWasmModule>();

function getCompiledModule(wasmBytes: Uint8Array): CachedWasmModule {
  const hit = compiledModuleCache.get(wasmBytes);
  if (hit) return hit;
  const mod = new WebAssembly.Module(wasmBytes as BufferSource);
  const sections = [
    ...WebAssembly.Module.customSections(mod, "verin.manifest"),
    ...WebAssembly.Module.customSections(mod, "statescript.manifest"),
  ];
  if (sections.length === 0) {
    throw new Error("WASM module is missing custom section 'verin.manifest'");
  }
  const text = new TextDecoder().decode(new Uint8Array(sections[0]));
  const manifest = JSON.parse(text) as EmbeddedManifest;
  const entry: CachedWasmModule = { mod, manifest, wasmHash: sha256Hex(wasmBytes) };
  compiledModuleCache.set(wasmBytes, entry);
  return entry;
}

export function readManifest(wasmBytes: Uint8Array): EmbeddedManifest {
  return getCompiledModule(wasmBytes).manifest;
}

export function verifyJournal(journal: JournalEntry[]): { ok: boolean; error?: string } {
  let prev = "genesis";
  for (let i = 0; i < journal.length; i++) {
    const entry = journal[i];
    if (entry.prevHash !== prev) {
      return { ok: false, error: `Hash chain break at seq ${entry.seq}: expected prevHash ${prev}, got ${entry.prevHash}` };
    }
    const expected = hashJournalEntry({ ...entry, hash: "" });
    if (entry.hash !== expected) {
      return { ok: false, error: `Tampered journal entry at seq ${entry.seq}` };
    }
    prev = entry.hash;
  }
  return { ok: true };
}

function hashJournalEntry(entry: Omit<JournalEntry, "hash"> & { hash?: string }): string {
  const { hash: _ignored, ...body } = entry;
  return createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

function appendJournal(
  journal: JournalEntry[],
  fields: Omit<JournalEntry, "seq" | "prevHash" | "hash">,
): void {
  const prevHash = journal.length > 0 ? journal[journal.length - 1].hash : "genesis";
  const partial = { seq: journal.length + 1, ...fields, prevHash };
  const hash = hashJournalEntry(partial);
  journal.push({ ...partial, hash });
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function initMachine(
  wasmBytes: Uint8Array,
  inputs: Record<string, unknown> = {},
  options: HostOptions = {},
): StepResult {
  const rtMeta = readWasmRtMeta(wasmBytes);
  if (rtMeta) {
    const m = createWasmRtMachine(wasmBytes, rtMeta, inputs, {
      mode: options.mode,
      fuelLimit: options.fuelLimit,
      allow: options.allow,
      checkInvariants: options.checkInvariants,
      recordJournal: options.recordJournal,
      lazySnapshots: options.lazySnapshots,
      invariantErrorCtor: InvariantViolationError,
    });
    const snap = m.getSnapshot() as unknown as Snapshot;
    const res: StepResult = {
      ok: true,
      snapshot: snap,
      done: snap.done,
      eventuallySatisfied: snap.done,
      output: snap.output,
      emits: [],
      ptyOutput: "",
      fuelUsed: 0,
      views: m.views(),
    };
    m.close();
    return res;
  }
  const cached = getCompiledModule(wasmBytes);
  const manifest = cached.manifest;
  enforceCapabilities(manifest, options.allow);

  const snapshot: Snapshot = {
    version: manifest.version,
    wasmHash: cached.wasmHash,
    traceId: newTraceId(),
    state: manifest.initialState,
    stateArgs: {},
    inputs: { ...inputs },
    rootVars: {},
    stateVars: {},
    pinnedFlags: {},
    postponed: [],
    done: false,
    transitionSeq: 0,
    journal: [],
  };

  const isNonSafe = options.mode === "fast" || options.mode === "raw" || manifest.mode === "raw";
  const shouldJournal = options.recordJournal ?? !isNonSafe;
  if (shouldJournal) {
    appendJournal(snapshot.journal, { kind: "init", toState: manifest.initialState });
  }

  const rootSpanStart = Date.now();
  const rootSpanId = newSpanId();
  const rt = createRuntime(wasmBytes, manifest, snapshot, options, rootSpanId);
  rt.exports.init_machine();
  rt.pinDurableHeap();
  rt.enterAndSettle(manifest.initialState, []);
  rt.assertInvariants();
  rt.flushNumGlobals();
  snapshot.parentSpanId = rootSpanId;
  options.telemetry?.onSpan?.({
    traceId: snapshot.traceId,
    spanId: rootSpanId,
    name: `machine.init:${manifest.initialState}`,
    kind: "SERVER",
    startTimeMs: rootSpanStart,
    endTimeMs: Date.now(),
    status: "OK",
    attributes: {
      "verin.state": snapshot.state,
      "verin.done": snapshot.done,
    },
    events: [],
  });
  return rt.toStepResult(true);
}

function resolveEventId(eventIds: Record<string, number>, evName: string): number | undefined {
  const exact = eventIds[evName];
  if (exact !== undefined) return exact;
  let dot = evName.lastIndexOf(".");
  while (dot > 0) {
    const pref = eventIds[`${evName.slice(0, dot)}.*`];
    if (pref !== undefined) return pref;
    dot = evName.lastIndexOf(".", dot - 1);
  }
  return eventIds["*"];
}

export function stepMachine(
  wasmBytes: Uint8Array,
  savedSnapshot: Snapshot,
  event: StepEvent,
  options: HostOptions = {},
): StepResult {
  const rtMeta = readWasmRtMeta(wasmBytes);
  if (rtMeta) {
    const m = createWasmRtMachine(wasmBytes, rtMeta, savedSnapshot.inputs ?? {}, {
      mode: options.mode,
      fuelLimit: options.fuelLimit,
      allow: options.allow,
      checkInvariants: options.checkInvariants,
      recordJournal: options.recordJournal,
      lazySnapshots: options.lazySnapshots,
      invariantErrorCtor: InvariantViolationError,
      restoredSnapshot: savedSnapshot,
    });
    const stepRes = m.step(event);
    const snap = m.getSnapshot() as unknown as Snapshot;
    const res: StepResult = {
      ok: Boolean(stepRes.ok),
      refused: stepRes.refused,
      snapshot: snap,
      done: snap.done,
      eventuallySatisfied: snap.done,
      output: snap.output,
      emits: stepRes.emits ?? [],
      ptyOutput: "",
      fuelUsed: stepRes.fuelUsed ?? 0,
      views: m.views(),
    };
    m.close();
    return res;
  }
  const manifest = readManifest(wasmBytes);
  enforceCapabilities(manifest, options.allow);

  const snapshot: Snapshot = JSON.parse(JSON.stringify(savedSnapshot)) as Snapshot;
  if (!Array.isArray(snapshot.postponed)) snapshot.postponed = [];
  if (!snapshot.pinnedFlags) snapshot.pinnedFlags = {};
  if (!snapshot.traceId) snapshot.traceId = newTraceId();

  if (snapshot.done) {
    return {
      ok: false,
      refused: {
        event: event.name,
        state: snapshot.state,
        reason: `Machine is already in final state '${snapshot.state}'`,
        allowedEvents: [],
      },
      snapshot,
      done: true,
      eventuallySatisfied: true,
      output: snapshot.output,
      emits: [],
      ptyOutput: "",
      fuelUsed: 0,
    };
  }

  const isNonSafe = options.mode === "fast" || options.mode === "raw" || manifest.mode === "raw";
  const shouldJournal = options.recordJournal ?? !isNonSafe;
  const stepStart = Date.now();
  const stepSpanId = newSpanId();
  const prevParentSpan = snapshot.parentSpanId;
  const rt = createRuntime(wasmBytes, manifest, snapshot, options, stepSpanId);
  // Restore secrets and numeric WASM globals on each wakeup
  rt.initSecretsOnly();
  rt.loadNumGlobals();

  const stateEntry = manifest.states.find((s) => s.name === snapshot.state);
  if (!stateEntry) {
    throw new Error(`Snapshot references unknown state '${snapshot.state}'`);
  }

  const allowed = [
    ...stateEntry.events,
    ...stateEntry.timers.map((_, idx) => `__timer_${stateEntry.name}_${idx}__`),
  ];

  // Match explicit event ID, dot-prefix wildcard (`err.*`), or global wildcard `*` handler!
  const eventId = resolveEventId(manifest.eventIds, event.name);
  if (eventId === undefined) {
    const reason = `Event '${event.name}' is not allowed in state '${snapshot.state}'`;
    if (shouldJournal) {
      appendJournal(snapshot.journal, {
        kind: "refusal",
        fromState: snapshot.state,
        event: event.name,
        reason,
        allowedEvents: allowed,
      });
    }
    options.telemetry?.onSpan?.({
      traceId: snapshot.traceId,
      spanId: stepSpanId,
      parentSpanId: prevParentSpan,
      name: `machine.step:${event.name}`,
      kind: "SERVER",
      startTimeMs: stepStart,
      endTimeMs: Date.now(),
      status: "ERROR",
      attributes: { "verin.state": snapshot.state, "verin.refused": true },
      events: [{ name: "refusal", timeMs: Date.now(), attributes: { reason } }],
    });
    return rt.toStepResult(false, { event: event.name, state: snapshot.state, reason, allowedEvents: allowed });
  }

  rt.setCurrentEvent(event);
  const handled = rt.exports.handle_event(stateEntry.id, eventId);

  if (handled === 0) {
    const reason = `Event '${event.name}' refused in state '${snapshot.state}' (no matching handler or guard failed)`;
    if (shouldJournal) {
      appendJournal(snapshot.journal, {
        kind: "refusal",
        fromState: snapshot.state,
        event: event.name,
        reason,
        allowedEvents: allowed,
      });
    }
    options.telemetry?.onSpan?.({
      traceId: snapshot.traceId,
      spanId: stepSpanId,
      parentSpanId: prevParentSpan,
      name: `machine.step:${event.name}`,
      kind: "SERVER",
      startTimeMs: stepStart,
      endTimeMs: Date.now(),
      status: "ERROR",
      attributes: { "verin.state": snapshot.state, "verin.refused": true },
      events: [{ name: "refusal", timeMs: Date.now(), attributes: { reason } }],
    });
    rt.flushNumGlobals();
    return rt.toStepResult(false, { event: event.name, state: snapshot.state, reason, allowedEvents: allowed });
  }

  const pending = rt.consumePendingTransition();
  if (pending) {
    rt.performTransition(stateEntry, pending.targetId, pending.args, event.name);
    rt.assertInvariants();
    // Replay postponed events in FIFO order after transitioning into a new state!
    rt.replayPostponed();
  } else {
    rt.refreshWaiting();
    rt.assertInvariants();
  }
  rt.flushNumGlobals();

  snapshot.parentSpanId = stepSpanId;
  options.telemetry?.onSpan?.({
    traceId: snapshot.traceId,
    spanId: stepSpanId,
    parentSpanId: prevParentSpan,
    name: `machine.step:${event.name}`,
    kind: "SERVER",
    startTimeMs: stepStart,
    endTimeMs: Date.now(),
    status: "OK",
    attributes: {
      "verin.from_state": stateEntry.name,
      "verin.to_state": snapshot.state,
      "verin.done": snapshot.done,
    },
    events: [],
  });
  return rt.toStepResult(true);
}

/**
 * High-throughput live WASM session: reuses a single compiled WebAssembly.Module
 * and live WebAssembly.Instance across events without per-step JSON cloning.
 */
export function createLiveMachine(
  wasmBytes: Uint8Array,
  inputs: Record<string, unknown> = {},
  options: HostOptions = {},
  restoredSnapshot?: Snapshot,
): LiveMachine {
  if (!restoredSnapshot) {
    const rtMeta = readWasmRtMeta(wasmBytes);
    if (rtMeta) {
      return createWasmRtMachine(wasmBytes, rtMeta, inputs, {
        mode: options.mode,
        fuelLimit: options.fuelLimit,
        allow: options.allow,
        checkInvariants: options.checkInvariants,
        recordJournal: options.recordJournal,
        lazySnapshots: options.lazySnapshots,
        invariantErrorCtor: InvariantViolationError,
      }) as unknown as LiveMachine;
    }
  }
  const cached = getCompiledModule(wasmBytes);
  const manifest = cached.manifest;
  enforceCapabilities(manifest, options.allow);

  const snapshot: Snapshot = restoredSnapshot
    ? (JSON.parse(JSON.stringify(restoredSnapshot)) as Snapshot)
    : {
        version: manifest.version,
        wasmHash: cached.wasmHash,
        traceId: newTraceId(),
        state: manifest.initialState,
        stateArgs: {},
        inputs: { ...inputs },
        rootVars: {},
        stateVars: {},
        pinnedFlags: {},
        postponed: [],
        done: false,
        transitionSeq: 0,
        journal: [],
      };
  if (!Array.isArray(snapshot.postponed)) snapshot.postponed = [];
  if (!snapshot.pinnedFlags) snapshot.pinnedFlags = {};
  if (!snapshot.traceId) snapshot.traceId = newTraceId();

  const isRawMode = options.mode === "raw" || manifest.mode === "raw";
  const isFastMode = options.mode === "fast" || isRawMode;
  const shouldJournal = options.recordJournal ?? !isFastMode;
  const isLazySnapshots = options.lazySnapshots ?? isFastMode;

  const transientVars = new Set<string>(
    (manifest.vars ?? []).filter((v) => v.transient).map((v) => v.name),
  );
  const rt = createRuntime(wasmBytes, manifest, snapshot, options);
  let initialResult: StepResult;
  if (restoredSnapshot) {
    snapshot.rootVars ??= {};
    snapshot.stateVars ??= {};
    snapshot.stateArgs ??= {};
    snapshot.inputs ??= {};
    if (transientVars.size > 0) {
      const savedDurable = { ...snapshot.rootVars };
      rt.exports.init_machine();
      for (const [k, v] of Object.entries(savedDurable)) {
        if (!transientVars.has(k)) snapshot.rootVars[k] = v;
      }
      rt.pinDurableHeap();
    }
    rt.initSecretsOnly();
    rt.loadNumGlobals();
    initialResult = rt.toStepResult(true);
  } else {
    if (shouldJournal) {
      appendJournal(snapshot.journal, { kind: "init", toState: manifest.initialState });
    }
    rt.exports.init_machine();
    rt.pinDurableHeap();
    rt.enterAndSettle(manifest.initialState, []);
    rt.assertInvariants();
    rt.flushNumGlobals();
    initialResult = rt.toStepResult(true);
  }

  const rawStepArgs1: unknown[] = [undefined];
  const rawStepArgs2: unknown[] = [undefined, undefined];
  const rawStepArgs3: unknown[] = [undefined, undefined, undefined];
  let cachedStateName = snapshot.state;
  let cachedStateEntry = rt.stateByName.get(snapshot.state);

  return {
    manifest,
    snapshot,
    initialResult,
    eventIds: manifest.eventIds,
    rawExports: rt.exports as unknown as WebAssembly.Exports,
    step(event: StepEvent): StepResult {
      if (snapshot.done) {
        return {
          ok: false,
          refused: {
            event: event.name,
            state: snapshot.state,
            reason: `Machine is already in final state '${snapshot.state}'`,
            allowedEvents: [],
          },
          snapshot,
          done: true,
          eventuallySatisfied: true,
          output: snapshot.output,
          emits: [],
          ptyOutput: "",
          fuelUsed: 0,
        };
      }
      rt.resetStepBuffers();
      const stateEntry = rt.stateByName.get(snapshot.state);
      if (!stateEntry) throw new Error(`Snapshot references unknown state '${snapshot.state}'`);

      const eventId = resolveEventId(manifest.eventIds, event.name);
      if (eventId === undefined) {
        const allowed = [
          ...stateEntry.events,
          ...stateEntry.timers.map((_, idx) => `__timer_${stateEntry.name}_${idx}__`),
        ];
        const reason = `Event '${event.name}' is not allowed in state '${snapshot.state}'`;
        if (shouldJournal) {
          appendJournal(snapshot.journal, {
            kind: "refusal",
            fromState: snapshot.state,
            event: event.name,
            reason,
            allowedEvents: allowed,
          });
        }
        return {
          ok: false,
          refused: { event: event.name, state: snapshot.state, reason, allowedEvents: allowed },
          snapshot,
          done: snapshot.done,
          eventuallySatisfied: rt.checkEventually(),
          output: snapshot.output,
          emits: [],
          ptyOutput: "",
          fuelUsed: 0,
        };
      }

      rt.setCurrentEvent(event);
      const handled = rt.exports.handle_event(stateEntry.id, eventId);
      if (handled === 0) {
        const allowed = [
          ...stateEntry.events,
          ...stateEntry.timers.map((_, idx) => `__timer_${stateEntry.name}_${idx}__`),
        ];
        const reason = `Event '${event.name}' was refused by state '${snapshot.state}' (guard failed or no handler)`;
        if (shouldJournal) {
          appendJournal(snapshot.journal, {
            kind: "refusal",
            fromState: snapshot.state,
            event: event.name,
            reason,
            allowedEvents: allowed,
          });
        }
        return {
          ok: false,
          refused: { event: event.name, state: snapshot.state, reason, allowedEvents: allowed },
          snapshot,
          done: snapshot.done,
          eventuallySatisfied: rt.checkEventually(),
          output: snapshot.output,
          emits: [],
          ptyOutput: "",
          fuelUsed: rt.getFuelUsed(),
        };
      }

      const pend = rt.takePendingTransition();
      if (pend) {
        rt.performTransition(stateEntry, pend.targetId, pend.args, event.name);
        rt.replayPostponed();
      } else if (!isLazySnapshots && (stateEntry.timers.length > 0 || !snapshot.waiting)) {
        rt.refreshWaiting();
      }
      rt.assertInvariants();
      if (!isLazySnapshots) rt.flushNumGlobals();
      return rt.toStepResult(true, undefined, true);
    },
    stepFast(eventName: string, args?: unknown[]): FastStepResult {
      if (snapshot.done) {
        return {
          ok: false,
          state: snapshot.state,
          done: true,
          emits: [],
          refused: {
            event: eventName,
            state: snapshot.state,
            reason: `Machine is already in final state '${snapshot.state}'`,
            allowedEvents: [],
          },
        };
      }
      rt.resetStepBuffers();
      const stateEntry = rt.stateByName.get(snapshot.state);
      if (!stateEntry) throw new Error(`Snapshot references unknown state '${snapshot.state}'`);

      const eventId = resolveEventId(manifest.eventIds, eventName);
      if (eventId === undefined) {
        const allowed = [
          ...stateEntry.events,
          ...stateEntry.timers.map((_, idx) => `__timer_${stateEntry.name}_${idx}__`),
        ];
        const reason = `Event '${eventName}' is not allowed in state '${snapshot.state}'`;
        if (shouldJournal) {
          appendJournal(snapshot.journal, {
            kind: "refusal",
            fromState: snapshot.state,
            event: eventName,
            reason,
            allowedEvents: allowed,
          });
        }
        return {
          ok: false,
          state: snapshot.state,
          done: snapshot.done,
          emits: [],
          refused: { event: eventName, state: snapshot.state, reason, allowedEvents: allowed },
        };
      }

      rt.setCurrentEventFast(eventName, args);
      const handled = rt.exports.handle_event(stateEntry.id, eventId);
      if (handled === 0) {
        const allowed = [
          ...stateEntry.events,
          ...stateEntry.timers.map((_, idx) => `__timer_${stateEntry.name}_${idx}__`),
        ];
        const reason = `Event '${eventName}' was refused by state '${snapshot.state}' (guard failed or no handler)`;
        if (shouldJournal) {
          appendJournal(snapshot.journal, {
            kind: "refusal",
            fromState: snapshot.state,
            event: eventName,
            reason,
            allowedEvents: allowed,
          });
        }
        return {
          ok: false,
          state: snapshot.state,
          done: snapshot.done,
          emits: [],
          refused: { event: eventName, state: snapshot.state, reason, allowedEvents: allowed },
        };
      }

      const pend = rt.takePendingTransition();
      if (pend) {
        rt.performTransition(stateEntry, pend.targetId, pend.args, eventName);
        rt.replayPostponed();
      } else if (!isLazySnapshots && (stateEntry.timers.length > 0 || !snapshot.waiting)) {
        rt.refreshWaiting();
      }
      rt.assertInvariants();
      if (!isLazySnapshots) rt.flushNumGlobals();
      return {
        ok: true,
        state: snapshot.state,
        done: snapshot.done,
        emits: rt.takeEmits(),
      };
    },
    stepRaw(eventId: number, a0?: unknown, a1?: unknown, a2?: unknown): boolean {
      if (snapshot.done) return false;
      rt.resetStepBuffersRaw();
      if (cachedStateName !== snapshot.state) {
        cachedStateName = snapshot.state;
        cachedStateEntry = rt.stateByName.get(snapshot.state);
      }
      const stateEntry = cachedStateEntry;
      if (!stateEntry) return false;
      const argc = arguments.length - 1;
      let argsArr: unknown[] | undefined;
      if (argc === 1) {
        rawStepArgs1[0] = a0;
        argsArr = rawStepArgs1;
      } else if (argc === 2) {
        rawStepArgs2[0] = a0;
        rawStepArgs2[1] = a1;
        argsArr = rawStepArgs2;
      } else if (argc >= 3) {
        rawStepArgs3[0] = a0;
        rawStepArgs3[1] = a1;
        rawStepArgs3[2] = a2;
        argsArr = rawStepArgs3;
      }
      rt.setCurrentEventFast("", argsArr);
      const handled = rt.exports.handle_event(stateEntry.id, eventId);
      if (handled === 0) return false;
      const pend = rt.takePendingTransition();
      if (pend) {
        rt.performTransition(stateEntry, pend.targetId, pend.args, "");
        cachedStateName = snapshot.state;
        cachedStateEntry = rt.stateByName.get(snapshot.state);
        if (snapshot.postponed.length > 0) rt.replayPostponed();
      }
      return true;
    },
    view(name: string, a0?: unknown, a1?: unknown, a2?: unknown): unknown {
      const argc = arguments.length - 1;
      if (argc <= 3) return rt.evalViewFast(name, argc, a0, a1, a2);
      const rest = new Array<unknown>(argc);
      for (let i = 0; i < argc; i++) rest[i] = arguments[i + 1];
      return rt.evalViewByName(name, rest);
    },
    rawView(name: string): (...args: unknown[]) => unknown {
      return rt.getRawViewInvoker(name);
    },
    views(): Record<string, unknown> {
      return rt.evalAllViews();
    },
    getSnapshot(): Snapshot {
      rt.flushNumGlobals();
      if (isLazySnapshots && !snapshot.done) rt.refreshWaiting();
      const copy = JSON.parse(JSON.stringify(snapshot)) as Snapshot;
      if (transientVars.size > 0 && copy.rootVars) {
        for (const tv of transientVars) delete copy.rootVars[tv];
      }
      return copy;
    },
  };
}

export function evalView(
  wasmBytes: Uint8Array,
  snapshot: Snapshot,
  viewName: string,
  argsOrOptions: unknown[] | HostOptions = {},
  maybeOptions?: HostOptions,
): unknown {
  const args = Array.isArray(argsOrOptions) ? argsOrOptions : [];
  const options: HostOptions = Array.isArray(argsOrOptions) ? (maybeOptions ?? {}) : argsOrOptions;
  const manifest = readManifest(wasmBytes);
  const rt = createRuntime(wasmBytes, manifest, snapshot, options);
  rt.initSecretsOnly();
  rt.loadNumGlobals();
  return rt.evalViewByName(viewName, args);
}

export function evalViews(
  wasmBytes: Uint8Array,
  snapshot: Snapshot,
  options: HostOptions = {},
): Record<string, unknown> {
  const manifest = readManifest(wasmBytes);
  const rt = createRuntime(wasmBytes, manifest, snapshot, options);
  rt.initSecretsOnly();
  rt.loadNumGlobals();
  return rt.evalAllViews();
}

export function migrateMachine(
  newWasmBytes: Uint8Array,
  oldSnapshot: Snapshot,
  options: HostOptions = {},
): StepResult {
  const cached = getCompiledModule(newWasmBytes);
  const manifest = cached.manifest;
  enforceCapabilities(manifest, options.allow);

  const snapshot: Snapshot = JSON.parse(JSON.stringify(oldSnapshot)) as Snapshot;
  if (!snapshot.stateArgs) snapshot.stateArgs = {};
  if (!snapshot.stateVars) snapshot.stateVars = {};
  if (!snapshot.rootVars) snapshot.rootVars = {};
  if (!Array.isArray(snapshot.postponed)) snapshot.postponed = [];
  if (!snapshot.pinnedFlags) snapshot.pinnedFlags = {};
  if (!snapshot.traceId) snapshot.traceId = newTraceId();

  const fromVer = snapshot.version;
  const migIdx = (manifest.migrations ?? []).indexOf(fromVer);
  if (migIdx < 0) {
    throw new Error(
      `No 'migrate from ${fromVer}' handler declared in new module (available: [${(manifest.migrations ?? []).join(", ")}])`,
    );
  }

  // Ensure newly declared v2 root vars exist in rootVars so assignments inside `migrate from` persist!
  for (const v of manifest.vars ?? []) {
    if (!(v.name in snapshot.rootVars)) snapshot.rootVars[v.name] = null;
  }

  const isNonSafe = options.mode === "fast" || options.mode === "raw" || manifest.mode === "raw";
  const shouldJournal = options.recordJournal ?? !isNonSafe;
  const rt = createRuntime(newWasmBytes, manifest, snapshot, options);
  rt.initSecretsOnly();
  rt.loadNumGlobals();
  rt.exports.migrate_state?.(migIdx);
  const pend = rt.consumePendingTransition();
  if (pend) {
    const next = manifest.states.find((s) => s.id === pend.targetId);
    if (next) {
      snapshot.state = next.name;
      snapshot.stateArgs = {};
      next.params.forEach((p, idx) => {
        if (idx < pend.args.length) snapshot.stateArgs[p] = pend.args[idx];
      });
    }
  }
  snapshot.version = manifest.version;
  snapshot.wasmHash = cached.wasmHash;
  rt.flushNumGlobals();
  rt.refreshWaiting();
  rt.assertInvariants();
  if (shouldJournal) {
    appendJournal(snapshot.journal, {
      kind: "migrate",
      fromState: oldSnapshot.state,
      toState: snapshot.state,
      reason: `${fromVer} -> ${manifest.version}`,
    });
  }
  return rt.toStepResult(true);
}

export function cancelMachine(
  wasmBytes: Uint8Array,
  savedSnapshot: Snapshot,
  reason = "cancelled",
  options: HostOptions = {},
): StepResult {
  const manifest = readManifest(wasmBytes);
  const snapshot: Snapshot = JSON.parse(JSON.stringify(savedSnapshot)) as Snapshot;
  if (snapshot.done) {
    return { ok: true, snapshot, done: true, eventuallySatisfied: true, output: snapshot.output, emits: [], ptyOutput: "", fuelUsed: 0 };
  }
  const isNonSafe = options.mode === "fast" || options.mode === "raw" || manifest.mode === "raw";
  const shouldJournal = options.recordJournal ?? !isNonSafe;
  const rt = createRuntime(wasmBytes, manifest, snapshot, options);
  rt.initSecretsOnly();
  rt.loadNumGlobals();
  const cur = manifest.states.find((s) => s.name === snapshot.state);
  if (cur) rt.exports.exit_state(cur.id);
  rt.flushNumGlobals();
  snapshot.stateVars = {};
  snapshot.done = true;
  snapshot.waiting = undefined;
  snapshot.output = { cancelled: true, reason };
  if (shouldJournal) {
    appendJournal(snapshot.journal, { kind: "cancel", fromState: snapshot.state, reason });
  }
  return rt.toStepResult(true);
}

const PURE_BUILTIN_CAPS = new Set(["data", "json", "math", "bytes", "path", "ip", "glob", "map", "crypto"]);

function enforceCapabilities(manifest: EmbeddedManifest, allow?: string[]): void {
  if (manifest.capabilities.includes("unsafe.wasm") && (!allow || !allow.includes("unsafe.wasm"))) {
    throw new Error(
      `Capability policy denied: module requires 'unsafe.wasm', which must be explicitly granted via options.allow`,
    );
  }
  if (!allow) return;
  const allowSet = new Set(allow);
  for (const cap of manifest.capabilities) {
    if (!PURE_BUILTIN_CAPS.has(cap) && !allowSet.has(cap)) {
      throw new Error(`Capability policy denied: module requires '${cap}', allowed: [${allow.join(", ")}]`);
    }
  }
}

function createRuntime(
  wasmBytes: Uint8Array,
  manifest: EmbeddedManifest,
  snapshot: Snapshot,
  options: HostOptions,
  currentParentSpanId?: string,
) {
  const stateById = new Map<number, StateManifestEntry>(manifest.states.map((s) => [s.id, s]));
  const stateByName = new Map<string, StateManifestEntry>(manifest.states.map((s) => [s.name, s]));
  const frameByName = new Map<string, FrameSpec>((manifest.frames ?? []).map((f) => [f.name, f]));
  const grammarByName = new Map<string, CompiledGrammar>((manifest.grammars ?? []).map((g) => [g.name, g]));
  const viewList = manifest.views ?? [];
  const viewIndexByName = new Map<string, number>(viewList.map((v, i) => [v.name, i]));
  const zeroArgViews = viewList
    .map((v, idx) => ({ name: v.name, idx, paramsLen: v.params.length }))
    .filter((v) => v.paramsLen === 0);
  const hasSafetyChecks = (manifest.invariantCount ?? 0) > 0 || (manifest.ensureCount ?? 0) > 0;
  const hasEventuallyChecks = (manifest.eventuallyCount ?? 0) > 0;
  const redactedKeys = new Set<string>([
    ...(manifest.vars ?? []).filter((v) => v.sealed).map((v) => v.name),
    ...(manifest.secrets ?? []).map((s) => s.name),
    ...(manifest.secrets ?? []).map((s) => s.key),
  ]);
  const shMockCursor = new Map<string, number>();
  let ownedSql: SqlHandle | null = null;
  const getSql = (): SqlHandle => {
    if (options.sqlHandle) return options.sqlHandle;
    if (!ownedSql) {
      const target = options.sqlPath && options.sqlPath !== ":memory:" ? resolveConfinedPath(options.sqlPath) : ":memory:";
      ownedSql = new SqlHandle(target);
    }
    return ownedSql;
  };
  let ownedKv: KvStore | null = null;
  const getKv = (): KvStore => {
    if (!ownedKv) {
      const target = options.kvPath ? resolveConfinedPath(options.kvPath) : undefined;
      ownedKv = new KvStore(target, options.kvStore);
    }
    return ownedKv;
  };
  const rng = new SeededRng(options.seed ?? snapshot.traceId);

  const handles: unknown[] = [null];
  const alloc = (val: unknown): number => {
    if (val === null || val === undefined) return 0;
    handles.push(val);
    return handles.length - 1;
  };
  const LM_TAG = 0x40000000;
  const LM_PTR_MASK = 0x3fffffff;
  const textEncoder = new TextEncoder();
  const structSchemas = manifest.structs ?? [];
  let wasmDv: DataView | null = null;
  const getLmView = (): { u8: Uint8Array; dv: DataView } => {
    if (!wasmDv || !wasmBytesView || wasmBytesView.buffer !== wasmMemory.buffer || wasmDv.buffer !== wasmMemory.buffer) {
      wasmBytesView = new Uint8Array(wasmMemory.buffer);
      wasmDv = new DataView(wasmMemory.buffer);
    }
    return { u8: wasmBytesView, dv: wasmDv };
  };
  // Opt C: Pre-compile monomorphic per-struct JS object-literal decoders (eliminates slow megamorphic rec[fname] loop!)
  const fastStructDecoders: Array<((dv: DataView, derefFn: (h: number) => unknown, ptr: number) => Record<string, unknown>) | null> =
    structSchemas.map((schema) => {
      if (!schema || !schema.fieldKinds || !schema.fieldOffsets) return null;
      const identRe = /^[A-Za-z_][A-Za-z0-9_]*$/;
      const props: string[] = [];
      for (let i = 0; i < schema.fields.length; i++) {
        const fname = schema.fields[i];
        if (!identRe.test(fname)) return null;
        const k = schema.fieldKinds[i];
        const off = schema.fieldOffsets[i];
        if (k === "f") props.push(`${fname}: dv.getFloat64(p + ${off}, true)`);
        else if (k === "b") props.push(`${fname}: dv.getInt32(p + ${off}, true) !== 0`);
        else props.push(`${fname}: deref(dv.getInt32(p + ${off}, true))`);
      }
      try {
        return new Function("dv", "deref", "p", `return { ${props.join(", ")} };`) as (
          dv: DataView,
          derefFn: (h: number) => unknown,
          ptr: number,
        ) => Record<string, unknown>;
      } catch {
        return null;
      }
    });

  const lmPtrOf = new WeakMap<object, number>();
  const decodeLm = (ptr: number, rawTypedArrays = false): unknown => {
    const { u8, dv } = getLmView();
    const kind = dv.getInt32(ptr, true);
    if (kind === 1) {
      // TypedBuf: [0]=1, [4]=len, [8]=cap, [12]=elemKind, [16]=dataPtr
      const len = dv.getInt32(ptr + 4, true);
      const ek = dv.getInt32(ptr + 12, true);
      const dp = dv.getInt32(ptr + 16, true);
      const buf = wasmMemory.buffer;
      // Rank 11: Fast TypedArray view over wasm.memory.buffer (zero-copy when rawTypedArrays=true, fast Array.from otherwise)
      if (ek === 0) {
        const view = u8.subarray(dp, dp + len);
        if (rawTypedArrays) { lmPtrOf.set(view, ptr); return view; }
        const a = Array.from(view); lmPtrOf.set(a, ptr); return a;
      }
      if (ek === 1) {
        const view = new Int8Array(buf, dp, len);
        if (rawTypedArrays) { lmPtrOf.set(view, ptr); return view; }
        const a = Array.from(view); lmPtrOf.set(a, ptr); return a;
      }
      if (ek === 2 && (dp & 1) === 0) {
        const view = new Uint16Array(buf, dp, len);
        if (rawTypedArrays) { lmPtrOf.set(view, ptr); return view; }
        const a = Array.from(view); lmPtrOf.set(a, ptr); return a;
      }
      if (ek === 3 && (dp & 1) === 0) {
        const view = new Int16Array(buf, dp, len);
        if (rawTypedArrays) { lmPtrOf.set(view, ptr); return view; }
        const a = Array.from(view); lmPtrOf.set(a, ptr); return a;
      }
      if (ek === 4 && (dp & 3) === 0) {
        const view = new Uint32Array(buf, dp, len);
        if (rawTypedArrays) { lmPtrOf.set(view, ptr); return view; }
        const a = Array.from(view); lmPtrOf.set(a, ptr); return a;
      }
      if (ek === 5 && (dp & 3) === 0) {
        const view = new Int32Array(buf, dp, len);
        if (rawTypedArrays) { lmPtrOf.set(view, ptr); return view; }
        const a = Array.from(view); lmPtrOf.set(a, ptr); return a;
      }
      if (ek === 8 && (dp & 3) === 0) {
        const view = new Float32Array(buf, dp, len);
        if (rawTypedArrays) { lmPtrOf.set(view, ptr); return view; }
        const a = Array.from(view); lmPtrOf.set(a, ptr); return a;
      }
      if (ek === 9 && (dp & 7) === 0) {
        const view = new Float64Array(buf, dp, len);
        if (rawTypedArrays) { lmPtrOf.set(view, ptr); return view; }
        const a = Array.from(view); lmPtrOf.set(a, ptr); return a;
      }
      const out = new Array(len);
      switch (ek) {
        case 2: for (let i = 0; i < len; i++) out[i] = dv.getUint16(dp + i * 2, true); break;
        case 3: for (let i = 0; i < len; i++) out[i] = dv.getInt16(dp + i * 2, true); break;
        case 4: for (let i = 0; i < len; i++) out[i] = dv.getUint32(dp + i * 4, true); break;
        case 5: for (let i = 0; i < len; i++) out[i] = dv.getInt32(dp + i * 4, true); break;
        case 6: for (let i = 0; i < len; i++) out[i] = Number(dv.getBigUint64(dp + i * 8, true)); break;
        case 7: for (let i = 0; i < len; i++) out[i] = Number(dv.getBigInt64(dp + i * 8, true)); break;
        case 8: for (let i = 0; i < len; i++) out[i] = dv.getFloat32(dp + i * 4, true); break;
        case 9: for (let i = 0; i < len; i++) out[i] = dv.getFloat64(dp + i * 8, true); break;
        case 10: for (let i = 0; i < len; i++) out[i] = u8[dp + i] !== 0; break;
        default: for (let i = 0; i < len; i++) out[i] = deref(dv.getInt32(dp + i * 4, true)); break;
      }
      lmPtrOf.set(out, ptr);
      return out;
    }
    if (kind === 2) {
      // StrBuilder: [0]=2, [4]=len, [8]=cap, [12]=dataPtr
      const len = dv.getInt32(ptr + 4, true);
      const dp = dv.getInt32(ptr + 12, true);
      return decoder.decode(u8.subarray(dp, dp + len));
    }
    if (kind === 5) {
      // Rank 9 LmStr: [0]=5, [4]=len, [8]=dataPtr, [12]=flags (bit 0 = known ASCII)
      const len = dv.getInt32(ptr + 4, true);
      if (len === 0) return "";
      const dp = dv.getInt32(ptr + 8, true);
      if (len <= 48) {
        let ascii = true;
        let out = "";
        for (let i = 0; i < len; i++) {
          const b = u8[dp + i];
          if (b >= 0x80) { ascii = false; break; }
          out += String.fromCharCode(b);
        }
        if (ascii) return out;
      }
      return decoder.decode(u8.subarray(dp, dp + len));
    }
    if (kind === 6) {
      // LmBitSet: [0]=6, [4]=nbits, [8]=nbytes, [12]=dataPtr
      const nbits = dv.getInt32(ptr + 4, true);
      const nw32 = (nbits + 31) >>> 5;
      const dp = dv.getInt32(ptr + 12, true);
      const words = new Uint32Array(nw32);
      for (let i = 0; i < nw32; i++) words[i] = dv.getUint32(dp + i * 4, true);
      return new VerinBitSetObj(nbits, words);
    }
    if (kind === 3) {
      // Cursor: [0]=3, [4]=pos, [8]=len, [12]=dataPtr, [16]=bitOff
      const c = { pos: dv.getInt32(ptr + 4, true), len: dv.getInt32(ptr + 8, true) };
      lmPtrOf.set(c, ptr);
      return c;
    }
    if (kind === 4) {
      // Struct: [0]=4, [4]=structId, [8]=nfields, [12]=byteSize, packed unboxed/handle fields
      const structId = dv.getInt32(ptr + 4, true);
      const fastDec = fastStructDecoders[structId];
      if (fastDec) return fastDec(dv, deref, ptr);
      const nfields = dv.getInt32(ptr + 8, true);
      const schema = structSchemas[structId];
      const kinds = schema?.fieldKinds;
      const offsets = schema?.fieldOffsets;
      const rec: Record<string, unknown> = {};
      if (kinds && offsets) {
        for (let i = 0; i < nfields; i++) {
          const fname = schema.fields[i] ?? `f${i}`;
          const k = kinds[i];
          const off = ptr + offsets[i];
          if (k === "f") rec[fname] = dv.getFloat64(off, true);
          else if (k === "b") rec[fname] = dv.getInt32(off, true) !== 0;
          else rec[fname] = deref(dv.getInt32(off, true));
        }
      } else {
        for (let i = 0; i < nfields; i++) {
          const fname = schema?.fields[i] ?? `f${i}`;
          rec[fname] = deref(dv.getInt32(ptr + 12 + i * 4, true));
        }
      }
      return rec;
    }
    return null;
  };
  const deref = (h: number): unknown => ((h & LM_TAG) !== 0 ? decodeLm(h & LM_PTR_MASK) : handles[h]);

  const localFrames: Array<Map<string, unknown>> = [new Map()];
  let localFrameDepth = 1;
  const curLocals = () => localFrames[localFrameDepth - 1];
  const secrets = new Map<string, SecretHandle>();
  if (options.texts) {
    for (const [k, v] of Object.entries(options.texts)) curLocals().set(k, v);
  }
  const isRawMode = options.mode === "raw" || manifest.mode === "raw";
  const isFastMode = options.mode === "fast" || isRawMode;
  const shouldCheckInvariants = options.checkInvariants ?? !isFastMode;
  const shouldJournal = options.recordJournal ?? !isFastMode;
  const isLazySnapshots = options.lazySnapshots ?? isFastMode;
  let anySecretCreated = (manifest.secrets?.length ?? 0) > 0;

  const cwdStack: string[] = [resolve(options.cwd ?? process.cwd())];
  let subjectHandle = 0;
  let currentEvent: StepEvent = { name: "", args: [] };
  let pendingTransition: { targetId: number; args: unknown[] } | null = null;
  let transitionedFlag = false;
  const emits: EmittedEvent[] = [];
  const iterators = new Map<number, { it: Iterator<unknown>; value: unknown }>();
  let nextIterId = 1;
  let ptyBuf = "";
  let fuelUsed = 0;
  let fuelLimit = options.fuelLimit ?? 1_000_000;
  let fuelGlobal: WebAssembly.Global | null = null;
  let fuelGlobalStart = fuelLimit;
  const syncFuelFromWasm = () => {
    if (fuelGlobal) {
      const rem = Number(fuelGlobal.value);
      const delta = fuelGlobalStart - rem;
      if (delta > 0) fuelUsed += delta;
      fuelGlobalStart = rem;
    }
  };
  const syncFuelToWasm = () => {
    if (fuelGlobal) {
      const rem = Math.max(0, Math.min(0x7fffffff, Math.trunc(fuelLimit - fuelUsed)));
      fuelGlobal.value = rem;
      fuelGlobalStart = rem;
    }
  };
  let callLimit = Infinity;
  let callsUsed = 0;
  let deadlineMs = options.deadlineEpochMs ?? Infinity;
  let fsMode: "rw" | "ro" | "none" = (options.fsReadOnly || options.capAttenuation?.fsReadOnly !== undefined) ? "ro" : "rw";
  let webAllowedHosts: Set<string> | null = null;
  let scopedFlags: Record<string, unknown> = {};
  let scopedRng: SeededRng | null = null;
  const budgetStack: Array<{
    fuelLimit: number;
    callLimit: number;
    deadlineMs: number;
    fsMode: "rw" | "ro" | "none";
    webAllowedHosts: Set<string> | null;
    scopedFlags: Record<string, unknown>;
    scopedRng: SeededRng | null;
    pushedCwd?: boolean;
  }> = [];
  interface TxFrame {
    mode: "transact" | "sandbox";
    committed: boolean;
    failed: boolean;
    error?: string;
    savedRootVars: Record<string, unknown>;
    savedStateVars: Record<string, unknown>;
    savedStateArgs: Record<string, unknown>;
    fsBackups: Map<string, { existed: boolean; content?: Buffer }>;
  }
  const txStack: TxFrame[] = [];
  const backupFileForTx = (fullPath: string) => {
    for (const frame of txStack) {
      if (!frame.fsBackups.has(fullPath)) {
        if (existsSync(fullPath)) {
          try {
            frame.fsBackups.set(fullPath, { existed: true, content: readFileSync(fullPath) });
          } catch {
            frame.fsBackups.set(fullPath, { existed: true });
          }
        } else {
          frame.fsBackups.set(fullPath, { existed: false });
        }
      }
    }
  };
  const decoder = new TextDecoder();
  let wasmMemory: WebAssembly.Memory;
  let wasmBytesView: Uint8Array | null = null;
  let lmAllocFn: ((n: number) => number) | null = null;
  const memStrCache = new Map<number, string>();

  const readMemStr = (ptr: number, len: number): string => {
    const key = ptr * 65536 + len;
    const cached = memStrCache.get(key);
    if (cached !== undefined) return cached;
    const { u8 } = getLmView();
    const str = decoder.decode(u8.subarray(ptr, ptr + len));
    memStrCache.set(key, str);
    return str;
  };

  const assertNotSecret = (v: unknown) => {
    if (anySecretCreated && v instanceof SecretHandle) {
      throw new Error(`Secret '${v.keyName}' cannot be inspected, returned, or written outside authorized sinks`);
    }
  };

  const toText = (v: unknown): string => {
    assertNotSecret(v);
    if (v === null || v === undefined) return "";
    if (typeof v === "string") return v;
    if (typeof v === "object" && v !== null && "stdout" in v && typeof (v as { stdout: unknown }).stdout === "string") {
      return (v as { stdout: string }).stdout;
    }
    if (typeof v === "object" && v !== null && "text" in v && typeof (v as { text: unknown }).text === "string") {
      return (v as { text: string }).text;
    }
    return String(v);
  };

  const resolveConfinedPath = (p: string): string => {
    const root = cwdStack[0];
    const base = cwdStack[cwdStack.length - 1];
    const full = resolve(base, p);
    const rel = relative(root, full).replace(/\\/g, "/");
    if (rel.startsWith("..") || rel.includes("/../")) {
      throw new Error(`Path '${p}' escapes confined root '${root}'`);
    }
    const att = options.capAttenuation;
    if (att?.fsReadOnly) {
      if (!att.fsReadOnly.some((pat) => globMatch(pat, rel))) {
        throw new Error(`Capability denied: path '${rel}' blocked by 'under caps(fs: fs.readonly(...))'`);
      }
    }
    if (att?.fsAllow) {
      if (!att.fsAllow.some((pat) => globMatch(pat, rel))) {
        throw new Error(`Capability denied: path '${rel}' blocked by 'under caps(fs: fs.allow(...))'`);
      }
    }
    return full;
  };

  const env: Record<string, (...args: any[]) => any> = {
    str_const: (ptr: number, len: number) => alloc(readMemStr(ptr, len)),
    int_const: (val: bigint) => alloc(Number(val)),
    float_const: (val: number) => alloc(val),
    bool_const: (val: number) => alloc(val !== 0),
    null_const: () => 0,
    list_new: () => alloc([]),
    list_push: (listH: number, itemH: number) => {
      (deref(listH) as unknown[]).push(deref(itemH));
      return listH;
    },
    list_extend: (listH: number, srcH: number) => {
      const target = deref(listH) as unknown[];
      const src = deref(srcH);
      if (Array.isArray(src)) target.push(...src);
      else if (src instanceof StreamHandle) target.push(...src.collect());
      return listH;
    },
    is_list: (valH: number) => {
      const v = deref(valH);
      assertNotSecret(v);
      return Array.isArray(v) ? 1 : 0;
    },
    list_slice: (listH: number, start: number) => {
      const v = deref(listH);
      assertNotSecret(v);
      return alloc(Array.isArray(v) ? v.slice(start) : []);
    },
    unbox_i32: (h: number) => Math.trunc(Number(deref(h)) || 0) | 0,
    unbox_f64: (h: number) => Number(deref(h)),
    box_i32: (v: number) => alloc(v),
    box_f64: (v: number) => alloc(v),
    str_index_of: (strH: number, subH: number, from: number) => {
      const s = deref(strH);
      const sub = deref(subH);
      if (s instanceof Uint8Array || (Array.isArray(s) && lmPtrOf.has(s))) {
        return bytesFind(toBytes(s), Number(sub ?? 0), from);
      }
      return (typeof s === "string" ? s : toText(s)).indexOf(typeof sub === "string" ? sub : String(sub ?? ""), from);
    },
    str_slice2: (valH: number, start: number) => {
      const v = deref(valH);
      if (typeof v === "string") return alloc(v.slice(start));
      if (v instanceof Uint8Array) return alloc(v.slice(start));
      if (Array.isArray(v)) return alloc(v.slice(start));
      return alloc(toText(v).slice(start));
    },
    str_slice3: (valH: number, start: number, end: number) => {
      const v = deref(valH);
      if (typeof v === "string") return alloc(v.slice(start, end));
      if (v instanceof Uint8Array) return alloc(v.slice(start, end));
      if (Array.isArray(v)) return alloc(v.slice(start, end));
      return alloc(toText(v).slice(start, end));
    },
    str_starts: (strH: number, prefH: number) => {
      const s = deref(strH);
      const p = deref(prefH);
      if (s instanceof Uint8Array || (Array.isArray(s) && lmPtrOf.has(s))) {
        return bytesStarts(toBytes(s), toBytes(p)) ? 1 : 0;
      }
      return (typeof s === "string" ? s : toText(s)).startsWith(typeof p === "string" ? p : String(p ?? "")) ? 1 : 0;
    },
    str_ends: (strH: number, sufH: number) => {
      const s = deref(strH);
      const sf = deref(sufH);
      if (s instanceof Uint8Array || (Array.isArray(s) && lmPtrOf.has(s))) {
        return bytesEnds(toBytes(s), toBytes(sf)) ? 1 : 0;
      }
      return (typeof s === "string" ? s : toText(s)).endsWith(typeof sf === "string" ? sf : String(sf ?? "")) ? 1 : 0;
    },
    str_char_code: (strH: number, idx: number) => {
      const v = deref(strH);
      const s = typeof v === "string" ? v : toText(v);
      return idx >= 0 && idx < s.length ? s.charCodeAt(idx) : -1;
    },
    str_trim: (strH: number) => {
      const v = deref(strH);
      return alloc((typeof v === "string" ? v : toText(v)).trim());
    },
    str_split: (strH: number, sepH: number) => {
      const v = deref(strH);
      const sep = deref(sepH);
      return alloc((typeof v === "string" ? v : toText(v)).split(typeof sep === "string" ? sep : String(sep ?? "")));
    },
    val_len: (valH: number) => {
      const v = deref(valH);
      if (typeof v === "string" || Array.isArray(v) || v instanceof Uint8Array) return v.length;
      if (v instanceof VerinMapObj || v instanceof VerinBitSetObj) return v.len;
      if (v === null || v === undefined) return 0;
      if (anySecretCreated) assertNotSecret(v);
      if (v instanceof StreamHandle) return v.count();
      if (typeof v === "object") return Object.keys(v).length;
      return 0;
    },
    val_has: (objH: number, keyH: number) => {
      const target = deref(objH);
      const k = deref(keyH);
      if (anySecretCreated) {
        assertNotSecret(target);
        assertNotSecret(k);
      }
      if (target instanceof VerinMapObj) return target.has(typeof k === "string" ? k : String(k ?? "")) ? 1 : 0;
      if (Array.isArray(target)) return target.includes(k) ? 1 : 0;
      if (target && typeof target === "object" && !(target instanceof Uint8Array)) {
        return Object.prototype.hasOwnProperty.call(target, typeof k === "string" ? k : String(k ?? "")) ? 1 : 0;
      }
      return (typeof target === "string" ? target : toText(target)).includes(typeof k === "string" ? k : String(k ?? "")) ? 1 : 0;
    },
    rec_set_dyn: (objH: number, keyH: number, valH: number) => {
      const target = deref(objH);
      const rawKey = deref(keyH);
      const key = typeof rawKey === "string" ? rawKey : String(rawKey ?? "");
      const val = deref(valH);
      if (anySecretCreated) {
        assertNotSecret(target);
        assertNotSecret(val);
      }
      if (target instanceof VerinMapObj) {
        target.set(key, val);
        return alloc(target);
      }
      if (Array.isArray(target)) {
        const copy = target.slice();
        const rawIdx = typeof rawKey === "number" ? rawKey : Number(rawKey);
        const idx = rawIdx < 0 ? copy.length + rawIdx : rawIdx;
        if (Number.isInteger(idx) && idx >= 0) copy[idx] = val;
        return alloc(copy);
      }
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        return alloc(target && typeof target === "object" && !Array.isArray(target) ? { ...(target as Record<string, unknown>) } : {});
      }
      const copy: Record<string, unknown> =
        target && typeof target === "object" && !Array.isArray(target)
          ? { ...(target as Record<string, unknown>) }
          : {};
      copy[key] = val;
      return alloc(copy);
    },
    rec_del_dyn: (objH: number, keyH: number) => {
      const target = deref(objH);
      const rawKey = deref(keyH);
      const key = typeof rawKey === "string" ? rawKey : String(rawKey ?? "");
      if (anySecretCreated) assertNotSecret(target);
      if (target instanceof VerinMapObj) return alloc(target.del(key));
      const copy: Record<string, unknown> =
        target && typeof target === "object" && !Array.isArray(target)
          ? { ...(target as Record<string, unknown>) }
          : {};
      delete copy[key];
      return alloc(copy);
    },
    lm_copy_bytes: (valH: number, dstPtr: number, maxLen: number) => {
      const v = deref(valH);
      let bytes: Uint8Array;
      if (typeof v === "string") {
        bytes = textEncoder.encode(v);
      } else if (typeof v === "number") {
        bytes = new Uint8Array([Math.trunc(v) & 0xff]);
      } else if (v instanceof Uint8Array) {
        bytes = v;
      } else if (Array.isArray(v)) {
        bytes = new Uint8Array(v.length);
        for (let i = 0; i < v.length; i++) bytes[i] = Number(v[i]) & 0xff;
      } else {
        bytes = textEncoder.encode(toText(v));
      }
      if (dstPtr === 0) return bytes.length;
      const { u8 } = getLmView();
      const n = Math.min(bytes.length, maxLen);
      u8.set(bytes.subarray(0, n), dstPtr);
      return n;
    },
    lm_str_from_mem: (ptr: number, len: number) => {
      if (len <= 0) return alloc("");
      const { u8 } = getLmView();
      return alloc(decoder.decode(u8.subarray(ptr, ptr + len)));
    },
    lm_host_index_set: (objH: number, idx: number, valH: number) => {
      const target = deref(objH);
      if (Array.isArray(target)) {
        const i = idx < 0 ? target.length + idx : idx;
        if (i >= 0 && i < target.length) target[i] = deref(valH);
      }
    },
    lm_read_endian: (valH: number, mode: number, off: number) => {
      const v = deref(valH);
      const b = v instanceof Uint8Array ? v : typeof v === "string" ? textEncoder.encode(v) : Array.isArray(v) ? Uint8Array.from(v, (x) => Number(x) & 0xff) : null;
      if (!b) return 0;
      const nb = (mode === 0 || mode === 1 || mode === 8 || mode === 9) ? 2 : (mode === 2 || mode === 3 || mode === 10 || mode === 11) ? 4 : (mode === 4 || mode === 5) ? 8 : 3;
      if (off < 0 || off + nb > b.length) return 0;
      if (mode === 0) return ((b[off] << 8) | b[off + 1]) >>> 0;
      if (mode === 1) return ((b[off + 1] << 8) | b[off]) >>> 0;
      if (mode === 8) return (((b[off] << 8) | b[off + 1]) << 16) >> 16;
      if (mode === 9) return (((b[off + 1] << 8) | b[off]) << 16) >> 16;
      if (mode === 2) return (((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0);
      if (mode === 3) return (((b[off + 3] << 24) | (b[off + 2] << 16) | (b[off + 1] << 8) | b[off]) >>> 0);
      if (mode === 10) return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) | 0;
      if (mode === 11) return ((b[off + 3] << 24) | (b[off + 2] << 16) | (b[off + 1] << 8) | b[off]) | 0;
      if (mode === 6) return (((b[off] << 16) | (b[off + 1] << 8) | b[off + 2]) >>> 0);
      if (mode === 7) return (((b[off + 2] << 16) | (b[off + 1] << 8) | b[off]) >>> 0);
      let u = 0n;
      if (mode === 4) { for (let i = 0; i < 8; i++) u = (u << 8n) | BigInt(b[off + i]); }
      else { for (let i = 7; i >= 0; i--) u = (u << 8n) | BigInt(b[off + i]); }
      return Number(u);
    },
    lm_host_tbuf_op: (op: number, valH: number, a: number, bArg: number, val: number) => {
      const v = deref(valH);
      const encodeEndian = (mode: number, num: number): number[] => {
        const nm = mode >= 8 ? mode - 8 : mode;
        const u = BigInt.asUintN(64, BigInt(Math.trunc(num)));
        if (nm === 0) return [Number((u >> 8n) & 0xffn), Number(u & 0xffn)];
        if (nm === 1) return [Number(u & 0xffn), Number((u >> 8n) & 0xffn)];
        if (nm === 2) return [Number((u >> 24n) & 0xffn), Number((u >> 16n) & 0xffn), Number((u >> 8n) & 0xffn), Number(u & 0xffn)];
        if (nm === 3) return [Number(u & 0xffn), Number((u >> 8n) & 0xffn), Number((u >> 16n) & 0xffn), Number((u >> 24n) & 0xffn)];
        if (nm === 6) return [Number((u >> 16n) & 0xffn), Number((u >> 8n) & 0xffn), Number(u & 0xffn)];
        if (nm === 7) return [Number(u & 0xffn), Number((u >> 8n) & 0xffn), Number((u >> 16n) & 0xffn)];
        const out: number[] = [];
        if (nm === 4) { for (let i = 7; i >= 0; i--) out.push(Number((u >> BigInt(i * 8)) & 0xffn)); }
        else { for (let i = 0; i < 8; i++) out.push(Number((u >> BigInt(i * 8)) & 0xffn)); }
        return out;
      };
      if (op === 0) { // push_endian
        const bs = encodeEndian(a, val);
        if (Array.isArray(v)) { for (const x of bs) v.push(x); return valH; }
        return valH;
      }
      if (op === 1) { // write_endian(mode=a, off=bArg, val)
        const bs = encodeEndian(a, val);
        if (Array.isArray(v) && bArg >= 0 && bArg + bs.length <= v.length) {
          for (let i = 0; i < bs.length; i++) v[bArg + i] = bs[i];
        } else if (v instanceof Uint8Array && bArg >= 0 && bArg + bs.length <= v.length) {
          for (let i = 0; i < bs.length; i++) v[bArg + i] = bs[i];
        }
        return valH;
      }
      if (op === 2) { // align(align=a, pad=bArg)
        if (Array.isArray(v) && a > 1) {
          const rem = v.length % a;
          if (rem !== 0) {
            const need = a - rem;
            for (let i = 0; i < need; i++) v.push(bArg & 0xff);
          }
        }
        return valH;
      }
      if (op === 3 || op === 4) { // utf8_at / utf8_len(off=a)
        const b = v instanceof Uint8Array ? v : typeof v === "string" ? textEncoder.encode(v) : Array.isArray(v) ? Uint8Array.from(v, (x) => Number(x) & 0xff) : null;
        if (!b || a < 0 || a >= b.length) return op === 3 ? -1 : 0;
        const b0 = b[a];
        if (b0 < 0x80) return op === 3 ? b0 : 1;
        if ((b0 & 0xe0) === 0xc0 && a + 1 < b.length && (b[a + 1] & 0xc0) === 0x80) {
          const cp = ((b0 & 0x1f) << 6) | (b[a + 1] & 0x3f);
          if (cp >= 0x80) return op === 3 ? cp : 2;
        }
        if ((b0 & 0xf0) === 0xe0 && a + 2 < b.length && (b[a + 1] & 0xc0) === 0x80 && (b[a + 2] & 0xc0) === 0x80) {
          const cp = ((b0 & 0x0f) << 12) | ((b[a + 1] & 0x3f) << 6) | (b[a + 2] & 0x3f);
          if (cp >= 0x800 && !(cp >= 0xd800 && cp <= 0xdfff)) return op === 3 ? cp : 3;
        }
        if ((b0 & 0xf8) === 0xf0 && a + 3 < b.length && (b[a + 1] & 0xc0) === 0x80 && (b[a + 2] & 0xc0) === 0x80 && (b[a + 3] & 0xc0) === 0x80) {
          const cp = ((b0 & 0x07) << 18) | ((b[a + 1] & 0x3f) << 12) | ((b[a + 2] & 0x3f) << 6) | (b[a + 3] & 0x3f);
          if (cp >= 0x10000 && cp <= 0x10ffff) return op === 3 ? cp : 4;
        }
        return op === 3 ? 0xfffd : 1;
      }
      if (op === 5) { // resize(newLen=a)
        const target = a < 0 ? 0 : a;
        if (Array.isArray(v)) {
          if (target < v.length) v.length = target;
          else while (v.length < target) v.push(0);
        }
        return valH;
      }
      return valH;
    },
    rec_new: () => alloc({}),
    rec_set: (recH: number, kPtr: number, kLen: number, valH: number) => {
      (deref(recH) as Record<string, unknown>)[readMemStr(kPtr, kLen)] = deref(valH);
      return recH;
    },
    rec_merge: (recH: number, srcH: number) => {
      const target = deref(recH) as Record<string, unknown>;
      const src = deref(srcH);
      assertNotSecret(src);
      if (src && typeof src === "object" && !Array.isArray(src)) {
        Object.assign(target, src);
      }
      return recH;
    },
    get_var: (nPtr: number, nLen: number) => {
      const name = readMemStr(nPtr, nLen);
      if (secrets.has(name)) return alloc(secrets.get(name));
      if (curLocals().has(name)) return alloc(curLocals().get(name));
      if (name in snapshot.stateArgs) return alloc(snapshot.stateArgs[name]);
      if (name in snapshot.stateVars) return alloc(snapshot.stateVars[name]);
      if (name in snapshot.rootVars) return alloc(snapshot.rootVars[name]);
      if (name in snapshot.inputs) return alloc(snapshot.inputs[name]);
      return 0;
    },
    set_var: (nPtr: number, nLen: number, valH: number) => {
      const name = readMemStr(nPtr, nLen);
      const val = deref(valH);
      assertNotSecret(val);
      if (localFrameDepth === 1 && name in snapshot.stateVars) snapshot.stateVars[name] = val;
      else if (localFrameDepth === 1 && name in snapshot.rootVars) snapshot.rootVars[name] = val;
      else curLocals().set(name, val);
    },
    set_local: (nPtr: number, nLen: number, valH: number) => {
      curLocals().set(readMemStr(nPtr, nLen), deref(valH));
    },
    push_frame: () => {
      if (localFrameDepth >= localFrames.length) {
        localFrames.push(new Map());
      } else {
        localFrames[localFrameDepth].clear();
      }
      localFrameDepth++;
    },
    pop_frame: () => {
      if (localFrameDepth > 1) localFrameDepth--;
    },
    set_durable: (nPtr: number, nLen: number, valH: number, scopeKind: number) => {
      const name = readMemStr(nPtr, nLen);
      const val = deref(valH);
      assertNotSecret(val);
      if (scopeKind === 0) snapshot.rootVars[name] = val;
      else snapshot.stateVars[name] = val;
    },
    set_secret: (nPtr: number, nLen: number, valH: number) => {
      anySecretCreated = true;
      const name = readMemStr(nPtr, nLen);
      const v = deref(valH);
      if (v instanceof SecretHandle) secrets.set(name, v);
      else secrets.set(name, new SecretHandle(name, String(v ?? "")));
    },
    input_present: (nPtr: number, nLen: number) => {
      const name = readMemStr(nPtr, nLen);
      return name in snapshot.inputs && snapshot.inputs[name] !== undefined ? 1 : 0;
    },
    set_input_default: (nPtr: number, nLen: number, valH: number) => {
      const name = readMemStr(nPtr, nLen);
      snapshot.inputs[name] = deref(valH);
    },
    state_arg_present: (nPtr: number, nLen: number) => {
      const name = readMemStr(nPtr, nLen);
      return name in snapshot.stateArgs && snapshot.stateArgs[name] !== undefined ? 1 : 0;
    },
    set_state_arg_default: (nPtr: number, nLen: number, valH: number) => {
      const name = readMemStr(nPtr, nLen);
      snapshot.stateArgs[name] = deref(valH);
    },
    get_prop: (objH: number, kPtr: number, kLen: number) => {
      const obj = deref(objH);
      assertNotSecret(obj);
      const prop = readMemStr(kPtr, kLen);
      if (obj === null || obj === undefined) return 0;
      if (prop === "len") {
        if (typeof obj === "string" || Array.isArray(obj) || obj instanceof Uint8Array) return alloc(obj.length);
        if (obj instanceof VerinMapObj || obj instanceof VerinBitSetObj) return alloc(obj.len);
        if (typeof obj === "object") return alloc(Object.keys(obj).length);
      }
      if (prop === "byteLen") {
        if (typeof obj === "string") return alloc(Buffer.byteLength(obj, "utf8"));
        if (obj instanceof Uint8Array) return alloc(obj.byteLength);
      }
      if (obj instanceof VerinMapObj) return alloc(obj.get(prop));
      if (typeof obj === "object" && prop in (obj as Record<string, unknown>)) {
        return alloc((obj as Record<string, unknown>)[prop]);
      }
      if (prop === "length") {
        if (typeof obj === "string" || Array.isArray(obj) || obj instanceof Uint8Array) return alloc(obj.length);
        if (obj instanceof VerinMapObj || obj instanceof VerinBitSetObj) return alloc(obj.len);
      }
      return 0;
    },
    get_index: (objH: number, idxH: number) => {
      const obj = deref(objH);
      const idx = deref(idxH);
      if (obj instanceof VerinMapObj) return alloc(obj.get(typeof idx === "string" ? idx : String(idx ?? "")));
      if (obj instanceof Uint8Array && typeof idx === "number") {
        const i = idx < 0 ? obj.length + idx : idx;
        return alloc(i >= 0 && i < obj.length ? obj[i] : null);
      }
      if (Array.isArray(obj) && typeof idx === "number") {
        const i = idx < 0 ? obj.length + idx : idx;
        return alloc(obj[i]);
      }
      if (typeof obj === "string" && typeof idx === "number") {
        const i = idx < 0 ? obj.length + idx : idx;
        return alloc(obj[i] ?? null);
      }
      if (obj && typeof obj === "object") return alloc((obj as Record<string, unknown>)[String(idx)]);
      return 0;
    },
    bin_op: (op: number, lhsH: number, rhsH: number) => {
      const a = deref(lhsH) as any;
      const b = deref(rhsH) as any;
      assertNotSecret(a);
      assertNotSecret(b);
      switch (op) {
        case BIN_OP_CODES["+"]:
          if (Array.isArray(a) && Array.isArray(b)) return alloc([...a, ...b]);
          return alloc(typeof a === "string" || typeof b === "string" ? String(a) + String(b) : a + b);
        case BIN_OP_CODES["-"]: return alloc(a - b);
        case BIN_OP_CODES["*"]: return alloc(a * b);
        case BIN_OP_CODES["/"]: return alloc(a / b);
        case BIN_OP_CODES["%"]: return alloc(a % b);
        case BIN_OP_CODES["=="]: {
          if (a === b) return alloc(true);
          if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
            const ka = Object.keys(a);
            const kb = Object.keys(b);
            if (ka.length !== kb.length) return alloc(false);
            for (const k of ka) {
              if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return alloc(false);
            }
            return alloc(true);
          }
          return alloc(false);
        }
        case BIN_OP_CODES["!="]: {
          if (a === b) return alloc(false);
          if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
            const ka = Object.keys(a);
            const kb = Object.keys(b);
            if (ka.length !== kb.length) return alloc(true);
            for (const k of ka) {
              if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return alloc(true);
            }
            return alloc(false);
          }
          return alloc(true);
        }
        case BIN_OP_CODES["<"]: return alloc(a < b);
        case BIN_OP_CODES["<="]: return alloc(a <= b);
        case BIN_OP_CODES[">"]: return alloc(a > b);
        case BIN_OP_CODES[">="]: return alloc(a >= b);
        case BIN_OP_CODES["&&"]: return alloc(Boolean(a) ? b : a);
        case BIN_OP_CODES["||"]: return alloc(Boolean(a) ? a : b);
        case BIN_OP_CODES["??"]: return alloc(a !== null && a !== undefined ? a : b);
        default: throw new Error(`Unknown bin_op ${op}`);
      }
    },
    un_op: (op: number, valH: number) => {
      const a = deref(valH) as any;
      if (op === UN_OP_CODES["!"]) return alloc(!a);
      if (op === UN_OP_CODES["-"]) return alloc(-a);
      throw new Error(`Unknown un_op ${op}`);
    },
    is_truthy: (valH: number) => (deref(valH) ? 1 : 0),
    str_concat: (aH: number, bH: number) => alloc(toText(deref(aH)) + toText(deref(bH))),
    set_subject: (h: number) => { subjectHandle = h; },
    get_subject: () => subjectHandle,
    iter_len: (listH: number) => {
      const v = deref(listH);
      if (v instanceof StreamHandle) {
        const arr = v.collect();
        handles[listH] = arr;
        return arr.length;
      }
      return Array.isArray(v) ? v.length : 0;
    },
    iter_get: (listH: number, idx: number) => alloc((deref(listH) as unknown[])[idx]),
    range_new: (startH: number, endH: number, inclusive: number) => {
      const s = Math.trunc(Number(deref(startH)));
      const e = Math.trunc(Number(deref(endH)));
      const limit = inclusive ? e : e - 1;
      if (!Number.isFinite(s) || !Number.isFinite(limit) || limit < s) return alloc([]);
      const count = limit - s + 1;
      if (count > 1_000_000) {
        throw new Error(`Range ${s}..${inclusive ? "=" : ""}${e} exceeds maximum size (1,000,000)`);
      }
      const out = new Array<number>(count);
      for (let i = 0; i < count; i++) out[i] = s + i;
      return alloc(out);
    },
    is_record: (valH: number) => {
      const v = deref(valH);
      assertNotSecret(v);
      return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array) ? 1 : 0;
    },
    has_prop: (objH: number, kPtr: number, kLen: number) => {
      const obj = deref(objH);
      assertNotSecret(obj);
      if (obj === null || typeof obj !== "object") return 0;
      return readMemStr(kPtr, kLen) in (obj as Record<string, unknown>) ? 1 : 0;
    },
    in_range: (valH: number, start: number, end: number, inclusive: number) => {
      const v = deref(valH);
      assertNotSecret(v);
      if (typeof v !== "number") return 0;
      return v >= start && (inclusive ? v <= end : v < end) ? 1 : 0;
    },
    iter_open: (srcH: number) => {
      const v = deref(srcH);
      const it: Iterator<unknown> =
        v instanceof StreamHandle
          ? v[Symbol.iterator]()
          : Array.isArray(v)
            ? v[Symbol.iterator]()
            : [][Symbol.iterator]();
      const id = nextIterId++;
      iterators.set(id, { it, value: undefined });
      return id;
    },
    iter_next: (iterId: number) => {
      const st = iterators.get(iterId);
      if (!st) return 0;
      const r = st.it.next();
      if (r.done) return 0;
      st.value = r.value;
      return 1;
    },
    iter_value: (iterId: number) => {
      const st = iterators.get(iterId);
      return alloc(st?.value);
    },
    iter_close: (iterId: number) => {
      const st = iterators.get(iterId);
      if (st) {
        st.it.return?.();
        iterators.delete(iterId);
      }
    },
    sort_by_keys: (listH: number, keysH: number, desc: number) => {
      const list = deref(listH) as unknown[];
      const keys = deref(keysH) as any[];
      const cmpVal = (a: any, b: any): number => {
        if (a === b) return 0;
        if (Array.isArray(a) && Array.isArray(b)) {
          const n = Math.min(a.length, b.length);
          for (let i = 0; i < n; i++) {
            const c = cmpVal(a[i], b[i]);
            if (c !== 0) return c;
          }
          return a.length - b.length;
        }
        if (a === null || a === undefined) return -1;
        if (b === null || b === undefined) return 1;
        return a < b ? -1 : a > b ? 1 : 0;
      };
      const paired = list.map((item, i) => ({ item, key: keys[i] }));
      paired.sort((a, b) => {
        const cmp = cmpVal(a.key, b.key);
        return desc ? -cmp : cmp;
      });
      return alloc(paired.map((p) => p.item));
    },
    push_cwd: (dirH: number) => { cwdStack.push(resolveConfinedPath(String(deref(dirH)))); },
    pop_cwd: () => { if (cwdStack.length > 1) cwdStack.pop(); },
    event_arg: (idx: number) => alloc((currentEvent.args ?? [])[idx]),
    fuel_tick: (cost: number) => {
      syncFuelFromWasm();
      fuelUsed += cost;
      if (fuelUsed >= fuelLimit) {
        throw new Error(`Fuel budget exceeded (${fuelUsed} > ${fuelLimit})`);
      }
      if (deadlineMs !== Infinity && Date.now() > deadlineMs) {
        throw new Error(`Time budget exceeded in 'within' block`);
      }
      syncFuelToWasm();
    },
    tx_begin: (mode: number) => {
      flushNumGlobals();
      txStack.push({
        mode: mode === 1 ? "sandbox" : "transact",
        committed: false,
        failed: false,
        savedRootVars: JSON.parse(JSON.stringify(snapshot.rootVars)),
        savedStateVars: JSON.parse(JSON.stringify(snapshot.stateVars)),
        savedStateArgs: JSON.parse(JSON.stringify(snapshot.stateArgs)),
        fsBackups: new Map(),
      });
    },
    tx_commit: () => {
      const top = txStack[txStack.length - 1];
      if (top) top.committed = true;
    },
    tx_rollback: (reasonH: number) => {
      const top = txStack[txStack.length - 1];
      if (top) {
        top.failed = true;
        top.error = reasonH ? toText(deref(reasonH)) : "rollback";
      }
    },
    tx_end: (valH: number) => {
      const top = txStack.pop();
      const val = deref(valH);
      if (!top) return alloc({ ok: true, committed: true, rolledBack: false, value: val });
      const shouldCommit = top.mode === "transact" ? !top.failed : top.committed && !top.failed;
      if (!shouldCommit) {
        snapshot.rootVars = top.savedRootVars;
        snapshot.stateVars = top.savedStateVars;
        snapshot.stateArgs = top.savedStateArgs;
        loadNumGlobals();
        for (const [filePath, bak] of top.fsBackups) {
          if (bak.existed && bak.content !== undefined) {
            writeFileSync(filePath, bak.content);
          } else if (!bak.existed && existsSync(filePath)) {
            rmSync(filePath, { recursive: true, force: true });
          }
        }
        return alloc({
          ok: false,
          committed: false,
          rolledBack: true,
          error: top.error ?? (top.mode === "sandbox" ? "sandbox discarded" : "rollback"),
        });
      }
      return alloc({ ok: true, committed: true, rolledBack: false, value: val });
    },
    check_propagate: (valH: number, mode: number) => {
      const val = deref(valH) as any;
      const isErr = val && typeof val === "object" && val.ok === false;
      if (!isErr) return 0;
      const errMsg = String(val.error ?? val.stderr ?? "operation failed");
      if (mode === 1) {
        const top = txStack[txStack.length - 1];
        if (top) {
          top.failed = true;
          top.error = errMsg;
        }
        return 1;
      }
      if (mode === 2) {
        return 1;
      }
      throw new Error(`Error propagated via '?': ${errMsg}`);
    },
    within_push: (budgetH: number) => {
      syncFuelFromWasm();
      const cfg = (deref(budgetH) ?? {}) as Record<string, unknown>;
      budgetStack.push({
        fuelLimit,
        callLimit,
        deadlineMs,
        fsMode,
        webAllowedHosts: webAllowedHosts ? new Set(webAllowedHosts) : null,
        scopedFlags: { ...scopedFlags },
        scopedRng,
        pushedCwd: typeof cfg.__cwd === "string",
      });
      if (typeof cfg.fuel === "number") fuelLimit = Math.min(fuelLimit, fuelUsed + cfg.fuel);
      syncFuelToWasm();
      if (typeof cfg.calls === "number") callLimit = Math.min(callLimit, callsUsed + cfg.calls);
      if (typeof cfg.time === "number") deadlineMs = Math.min(deadlineMs, Date.now() + cfg.time);
      if (cfg.__caps && typeof cfg.__caps === "object") {
        const caps = cfg.__caps as Record<string, unknown>;
        if (caps.fs === "none") {
          fsMode = "none";
        } else if (caps.fs === "ro" && fsMode === "rw") {
          fsMode = "ro";
        }
        if (Array.isArray(caps.web)) {
          const next = new Set(caps.web.map((h) => String(h).toLowerCase()));
          if (webAllowedHosts === null) {
            webAllowedHosts = next;
          } else {
            webAllowedHosts = new Set([...webAllowedHosts].filter((h) => next.has(h)));
          }
        }
      }
      if (cfg.__flags && typeof cfg.__flags === "object") {
        scopedFlags = { ...scopedFlags, ...(cfg.__flags as Record<string, unknown>) };
      }
      if (typeof cfg.__seed === "number") {
        scopedRng = new SeededRng(cfg.__seed);
      }
      if (typeof cfg.__cwd === "string") {
        cwdStack.push(resolveConfinedPath(cfg.__cwd));
      }
    },
    within_pop: () => {
      syncFuelFromWasm();
      const prev = budgetStack.pop();
      if (prev) {
        fuelLimit = prev.fuelLimit;
        callLimit = prev.callLimit;
        deadlineMs = prev.deadlineMs;
        fsMode = prev.fsMode;
        webAllowedHosts = prev.webAllowedHosts;
        scopedFlags = prev.scopedFlags;
        scopedRng = prev.scopedRng;
        if (prev.pushedCwd && cwdStack.length > 1) cwdStack.pop();
      }
      syncFuelToWasm();
    },
    emit_event: (pPtr: number, pLen: number, argsH: number) => {
      const port = readMemStr(pPtr, pLen);
      const args = (deref(argsH) as unknown[]) ?? [];
      for (const a of args) assertNotSecret(a);
      emits.push({ port, args });
    },
    postpone_event: () => {
      snapshot.postponed.push({ name: currentEvent.name, args: currentEvent.args ? [...currentEvent.args] : [] });
      if (shouldJournal) {
        appendJournal(snapshot.journal, {
          kind: "postpone",
          fromState: snapshot.state,
          event: currentEvent.name,
        });
      }
    },
    in_state: (nPtr: number, nLen: number) => alloc(snapshot.state === readMemStr(nPtr, nLen)),
    transition: (targetId: number, argsListH: number) => {
      const args = (deref(argsListH) as unknown[]) ?? [];
      for (const a of args) assertNotSecret(a);
      pendingTransition = { targetId, args };
      transitionedFlag = true;
    },
    finish: (finalStateId: number, resultH: number) => {
      const st = stateById.get(finalStateId);
      const finalName = st?.name ?? "done";
      const val = deref(resultH);
      assertNotSecret(val);
      snapshot.state = finalName;
      snapshot.done = true;
      snapshot.output = val;
      snapshot.waiting = undefined;
      transitionedFlag = true;
      if (shouldJournal) {
        appendJournal(snapshot.journal, { kind: "finish", toState: finalName });
      }
    },
    has_transitioned: () => (transitionedFlag ? 1 : 0),
    call_shell: (argvH: number, stdinH: number, tryMode: number) => {
      const rawArgs = deref(argvH) as unknown[];
      const argv: string[] = [];
      for (const a of rawArgs) {
        assertNotSecret(a);
        if (Array.isArray(a)) argv.push(...a.map(String));
        else argv.push(String(a));
      }
      const cmdLine = argv.join(" ");
      const shStart = Date.now();
      const attSh = options.capAttenuation?.shAllow;
      if (attSh !== undefined) {
        const execCmd = argv[0] ?? "";
        const execBase = basename(execCmd);
        const allowed = attSh.some((pat) =>
          pat.includes("/") ? globMatch(pat, execCmd) : (execCmd === pat || execBase === pat || globMatch(pat, execBase)),
        );
        if (!allowed) {
          throw new Error(`Capability denied: shell command '${execCmd}' blocked by 'under caps(sh: sh.allow(...))'`);
        }
      }

      // Support deterministic shell mocking (used by inline `test` blocks!)
      if (options.shMocks && cmdLine in options.shMocks) {
        const entry = options.shMocks[cmdLine];
        const idx = shMockCursor.get(cmdLine) ?? 0;
        const rule = Array.isArray(entry) ? entry[Math.min(idx, entry.length - 1)] : entry;
        shMockCursor.set(cmdLine, idx + 1);
        const mockCode = rule.code ?? (rule.ok ? 0 : 1);
        const mockRes = {
          ok: rule.ok,
          code: mockCode,
          exitCode: mockCode,
          stdout: rule.stdout ?? "",
          stderr: rule.stderr ?? "",
        };
        if (!mockRes.ok && !tryMode) {
          throw new Error(`Mocked shell command failed (exit ${mockRes.code}): ${cmdLine}`);
        }
        return alloc(mockRes);
      }

      const cmd = argv[0];
      const cmdArgs = argv.slice(1);
      const stdinText = stdinH !== 0 ? toText(deref(stdinH)) : undefined;
      let remMs: number | undefined;
      if (deadlineMs !== Infinity) {
        remMs = deadlineMs - Date.now();
        if (remMs <= 0) {
          const tRes = { ok: false, code: -1, exitCode: -1, stdout: "", stderr: "", reason: "timeout" as const };
          if (tryMode) return alloc(tRes);
          throw new Error(`Time budget exceeded in 'within' block`);
        }
      }
      const res = runShellSync({
        cmd,
        args: cmdArgs,
        cwd: cwdStack[cwdStack.length - 1],
        stdin: stdinText,
        timeoutMs: remMs,
        stderrTailBytes: options.stderrTailBytes,
        killGraceMs: options.killGraceMs,
        cancelFlag: options.cancelFlag,
      });
      options.telemetry?.onSpan?.({
        traceId: snapshot.traceId,
        spanId: newSpanId(),
        parentSpanId: currentParentSpanId,
        name: `cap.sh.exec:${cmd}`,
        kind: "CLIENT",
        startTimeMs: shStart,
        endTimeMs: Date.now(),
        status: res.ok ? "OK" : "ERROR",
        attributes: {
          "sh.cmd": cmd,
          "sh.exit_code": res.code,
          ...(res.reason ? { "sh.reason": res.reason } : {}),
        },
        events: [],
      });
      if (res.ok || tryMode) {
        return alloc(res);
      }
      const detail = res.reason ? `${res.reason}` : `exit ${res.code}`;
      throw new Error(`Shell command failed (${detail}): ${cmdLine}\n${res.stderr}`);
    },
    call_host: (nsPtr: number, nsLen: number, fnPtr: number, fnLen: number, argsH: number, tryMode: number) => {
      const ns = readMemStr(nsPtr, nsLen);
      const fn = readMemStr(fnPtr, fnLen);
      const args = (deref(argsH) as any[]) ?? [];
      if (!["pipe", "method", "builtin", "telemetry", "json", "data", "math", "parse", "str", "bytes", "map", "glob", "path", "ip"].includes(ns)) {
        callsUsed++;
        if (callsUsed > callLimit) {
          const msg = `Call budget exceeded in 'within' block (${callsUsed} > ${callLimit})`;
          if (tryMode) return alloc({ ok: false, error: msg });
          throw new Error(msg);
        }
      }
      if (deadlineMs !== Infinity && Date.now() > deadlineMs) {
        const msg = `Time budget exceeded in 'within' block`;
        if (tryMode) return alloc({ ok: false, error: msg });
        throw new Error(msg);
      }
      const callStart = Date.now();
      try {
        const result = dispatchHostCall(ns, fn, args);
        if (options.telemetry?.onSpan && !["pipe", "method", "builtin", "telemetry"].includes(ns)) {
          options.telemetry.onSpan({
            traceId: snapshot.traceId,
            spanId: newSpanId(),
            parentSpanId: currentParentSpanId,
            name: `cap.${ns}.${fn}`,
            kind: "CLIENT",
            startTimeMs: callStart,
            endTimeMs: Date.now(),
            status: "OK",
            attributes: { "verin.capability": ns, "verin.op": fn },
            events: [],
          });
        }
        return alloc(result);
      } catch (err: any) {
        if (tryMode) return alloc({ ok: false, error: err?.message ?? String(err) });
        throw err;
      }
    },
  };

  const dispatchHostCall = (ns: string, fn: string, args: any[]): unknown => {
    if (ns === "hostfn") {
      const impl = options.hostFns?.[fn];
      if (!impl) {
        throw new Error(`Host function '${fn}' was called but not provided in HostOptions.hostFns`);
      }
      return impl(...args);
    }
    if (ns === "builtin" && fn === "host_ensures_fail") {
      throw new InvariantViolationError(
        `Host function '${args[0]}' violated ensures #${args[1]} (returned ${JSON.stringify(args[2])})`,
        snapshot.state,
      );
    }
    if (ns === "builtin" && fn === "struct_inv_fail") {
      throw new InvariantViolationError(
        `Struct '${args[0]}' violated invariant #${args[1]}`,
        snapshot.state,
      );
    }
    if (ns === "builtin" && fn === "__par_run") {
      const parMode = String(args[0] ?? "parallel") as "parallel" | "race" | "map";
      const mergedEnv: Record<string, unknown> = {};
      for (let fi = 0; fi < localFrameDepth; fi++) {
        const frame = localFrames[fi];
        if (frame) {
          for (const [k, v] of frame.entries()) mergedEnv[k] = v;
        }
      }
      const rawEnv = (parMode === "map" ? args[3] : args[2]) as Record<string, unknown> | undefined;
      if (rawEnv && typeof rawEnv === "object") {
        for (const [k, v] of Object.entries(rawEnv)) mergedEnv[k] = v;
      }

      const invokeLocalThunk = (thunkName: string, item: unknown): unknown => {
        const prevSubj = subjectHandle;
        const fnExport = exports[thunkName] as ((envH: number, itemH: number) => number) | undefined;
        if (typeof fnExport !== "function") {
          throw new Error(`Missing WASM parallel thunk '${thunkName}'`);
        }
        const frame = new Map<string, unknown>();
        for (const [k, v] of Object.entries(mergedEnv)) frame.set(k, v);
        localFrames[localFrameDepth] = frame;
        localFrameDepth++;
        try {
          const itemH = item !== null && item !== undefined ? alloc(item) : 0;
          const resH = fnExport(0, itemH);
          return deref(resH);
        } finally {
          localFrameDepth--;
          subjectHandle = prevSubj;
        }
      };

      const canUseWorkers =
        options.parallelWorkers !== false &&
        isWasmWorkerPoolAvailable() &&
        txStack.length === 0 &&
        !anySecretCreated &&
        options.sqlHandle === undefined &&
        options.flagProvider === undefined &&
        options.telemetry === undefined &&
        options.statsProvider === undefined &&
        options.clockNow === undefined &&
        options.virtualFiles === undefined &&
        options.shMocks === undefined &&
        options.webMocks === undefined &&
        options.hostFns === undefined;

      const buildWorkerOpts = (): HostOptions => ({
        cwd: cwdStack[cwdStack.length - 1],
        allow: options.allow,
        fsReadOnly: options.fsReadOnly || fsMode === "ro",
        capAttenuation: options.capAttenuation,
        mode: options.mode,
        fuelLimit: Math.max(1000, fuelLimit - fuelUsed),
        webPolicy: options.webPolicy,
        stderrTailBytes: options.stderrTailBytes,
        killGraceMs: options.killGraceMs,
        recordJournal: false,
        checkInvariants: false,
        parallelWorkers: false,
        ...(deadlineMs !== Infinity ? { deadlineEpochMs: deadlineMs } : {}),
      });

      if (parMode === "map") {
        const thunkName = String(args[1] ?? "");
        const rawList = args[2];
        const items: unknown[] = Array.isArray(rawList)
          ? rawList
          : rawList && typeof (rawList as Iterable<unknown>)[Symbol.iterator] === "function"
            ? Array.from(rawList as Iterable<unknown>)
            : [];
        if (items.length === 0) return [];
        if (canUseWorkers && items.length >= 2) {
          flushNumGlobals();
          const snapCopy = JSON.parse(JSON.stringify(snapshot)) as Snapshot;
          const poolRes = runWasmPoolSync({
            mode: "map",
            wasmBytes,
            snapshot: snapCopy,
            tasks: items.map((item) => ({ thunkName, env: mergedEnv, item })),
            hostOpts: buildWorkerOpts(),
            cancelFlag: options.cancelFlag,
          });
          const out: unknown[] = [];
          for (const oc of poolRes.outcomes) {
            if (oc.ptyOutput) {
              ptyBuf += oc.ptyOutput;
              options.onPtyWrite?.(oc.ptyOutput);
            }
            if (oc.error) throw new Error(oc.error);
            out.push(oc.value);
          }
          return out;
        }
        return items.map((item) => invokeLocalThunk(thunkName, item));
      }

      const specs = (Array.isArray(args[1]) ? args[1] : []) as Array<{ name: string; thunk: string }>;
      if (specs.length === 0) {
        return parMode === "race" ? { ok: false, winner: null, errors: {} } : {};
      }

      if (canUseWorkers && specs.length >= 2) {
        flushNumGlobals();
        const snapCopy = JSON.parse(JSON.stringify(snapshot)) as Snapshot;
        const poolRes = runWasmPoolSync({
          mode: parMode,
          wasmBytes,
          snapshot: snapCopy,
          tasks: specs.map((sp) => ({ thunkName: sp.thunk, branchName: sp.name, env: mergedEnv, item: null })),
          hostOpts: buildWorkerOpts(),
          cancelFlag: options.cancelFlag,
        });
        for (const oc of poolRes.outcomes) {
          if (oc.ptyOutput) {
            ptyBuf += oc.ptyOutput;
            options.onPtyWrite?.(oc.ptyOutput);
          }
        }
        if (parMode === "parallel") {
          const out: Record<string, unknown> = {};
          for (let i = 0; i < specs.length; i++) {
            const oc = poolRes.outcomes[i]!;
            if (oc.error) throw new Error(oc.error);
            out[specs[i]!.name] = oc.value;
          }
          return out;
        }
        if (poolRes.winnerIdx >= 0 && poolRes.winnerIdx < specs.length) {
          const winOc = poolRes.outcomes[poolRes.winnerIdx]!;
          const winRec = winOc.value as Record<string, unknown>;
          return { winner: specs[poolRes.winnerIdx]!.name, value: winRec?.value };
        }
        const errs: Record<string, unknown> = {};
        for (let i = 0; i < specs.length; i++) {
          errs[specs[i]!.name] = poolRes.outcomes[i]?.value ?? { ok: false, error: poolRes.outcomes[i]?.error ?? "failed" };
        }
        return { ok: false, winner: null, errors: errs };
      }

      // Sequential fallback (browser, nested worker, single branch, or non-cloneable host callbacks)
      if (parMode === "parallel") {
        const out: Record<string, unknown> = {};
        for (const sp of specs) {
          out[sp.name] = invokeLocalThunk(sp.thunk, null);
        }
        return out;
      }
      const errs: Record<string, unknown> = {};
      for (const sp of specs) {
        const brRes = invokeLocalThunk(sp.thunk, null) as Record<string, unknown> | null;
        if (brRes && typeof brRes === "object" && brRes.ok) {
          return { winner: sp.name, value: brRes.value };
        }
        errs[sp.name] = brRes;
      }
      return { ok: false, winner: null, errors: errs };
    }
    if (ns === "host" && fn === "secret") {
      anySecretCreated = true;
      const key = String(args[0]);
      const val = options.secrets?.[key] ?? process.env[key] ?? "";
      return new SecretHandle(key, val);
    }
    if (ns === "host" && fn === "stats") {
      return options.statsProvider ? options.statsProvider() : { ok: true, live: false };
    }
    if (ns === "host" && fn === "traceId") {
      return snapshot.traceId;
    }
    if (ns === "host" && fn === "seq") {
      return snapshot.transitionSeq;
    }
    if (ns === "host" && fn === "idempotencyKey") {
      const label = args[0] !== undefined && args[0] !== null ? String(args[0]) : "";
      return label
        ? `${snapshot.traceId}:${snapshot.transitionSeq}:${label}`
        : `${snapshot.traceId}:${snapshot.transitionSeq}`;
    }

    if (ns === "flags") {
      const key = String(args[0]);
      const defaultVal = args[1] ?? (fn === "bool" ? false : fn === "int" ? 0 : "");
      const isLive = fn === "live";

      if (key in scopedFlags) {
        return scopedFlags[key];
      }

      // Sticky pin: once evaluated in this workflow run, keep pinned unless `flags.live`!
      if (!isLive && key in snapshot.pinnedFlags) {
        return snapshot.pinnedFlags[key];
      }

      const evalCtx = { ...snapshot.inputs, ...(options.flagContext ?? {}) };
      let resolved: unknown = defaultVal;
      if (options.flags) {
        if (typeof (options.flags as FlagProvider).evaluate === "function") {
          resolved = (options.flags as FlagProvider).evaluate(key, defaultVal, evalCtx);
        } else if (key in (options.flags as Record<string, unknown>)) {
          resolved = (options.flags as Record<string, unknown>)[key];
        }
      }
      if (!isLive) {
        snapshot.pinnedFlags[key] = resolved;
        if (shouldJournal) {
          appendJournal(snapshot.journal, {
            kind: "flag_exposure",
            fromState: snapshot.state,
            flagKey: key,
            flagValue: resolved,
          });
        }
      }
      return resolved;
    }

    if (ns === "telemetry") {
      const name = String(args[0]);
      const value = Number(args[1] ?? 1);
      const rawAttrs = (args[2] && typeof args[2] === "object" ? args[2] : {}) as Record<string, unknown>;
      const attrs = scrubAttributes(rawAttrs, redactedKeys);
      if (fn === "count") {
        options.telemetry?.onMetric?.({ kind: "counter", name, value, timeMs: Date.now(), attributes: attrs });
        return null;
      }
      if (fn === "gauge") {
        options.telemetry?.onMetric?.({ kind: "gauge", name, value, timeMs: Date.now(), attributes: attrs });
        return null;
      }
    }

    if (ns === "crypto") {
      if (fn === "randomBytes") {
        const n = Math.max(0, Math.trunc(Number(args[0] ?? 32)));
        return new Uint8Array(randomBytes(n));
      }
      if (fn === "eq") return cryptoEqBytes(toBytes(args[0]), toBytes(args[1]));
      if (fn === "hmac_sha256" || fn === "hmacSha256" || fn === "hmac.sha256") {
        return cryptoHmacSha256Hex(toBytes(args[0]), toBytes(args[1]));
      }
      if (fn === "hmac.sha512") return cryptoHmacSha512Hex(toBytes(args[0]), toBytes(args[1]));
      if (fn === "sha256") return createHash("sha256").update(toBytes(args[0])).digest("hex");
      if (fn === "sha256.bytes") return cryptoSha256Bytes(toBytes(args[0]));
      if (fn === "sha256.tap") return new StreamTap("sha256");
      if (fn === "sha512") return cryptoSha512Hex(toBytes(args[0]));
      if (fn === "sha512.bytes") return cryptoSha512Bytes(toBytes(args[0]));
      if (fn === "sha512.tap") return new StreamTap("sha512");
      if (fn === "blake3") return cryptoBlake3Hex(toBytes(args[0]));
      if (fn === "blake3.bytes") return cryptoBlake3Bytes(toBytes(args[0]));
      if (fn === "blake3.tap") return new StreamTap("blake3");
      if (fn === "aead.aes256gcm.seal") {
        return cryptoAeadSeal("aes-256-gcm", toBytes(args[0]), toBytes(args[1]), toBytes(args[2]), args[3] != null ? toBytes(args[3]) : undefined);
      }
      if (fn === "aead.aes256gcm.open") {
        return cryptoAeadOpen("aes-256-gcm", toBytes(args[0]), toBytes(args[1]), toBytes(args[2]), args[3] != null ? toBytes(args[3]) : undefined);
      }
      if (fn === "aead.chacha20.seal") {
        return cryptoAeadSeal("chacha20-poly1305", toBytes(args[0]), toBytes(args[1]), toBytes(args[2]), args[3] != null ? toBytes(args[3]) : undefined);
      }
      if (fn === "aead.chacha20.open") {
        return cryptoAeadOpen("chacha20-poly1305", toBytes(args[0]), toBytes(args[1]), toBytes(args[2]), args[3] != null ? toBytes(args[3]) : undefined);
      }
      if (fn === "ed25519.keygen") return cryptoEd25519Keygen();
      if (fn === "ed25519.sign") return cryptoEd25519Sign(toBytes(args[0]), toBytes(args[1]));
      if (fn === "ed25519.verify") return cryptoEd25519Verify(toBytes(args[0]), toBytes(args[1]), toBytes(args[2]));
      if (fn === "x25519.keygen") return cryptoX25519Keygen();
      if (fn === "x25519.shared") return cryptoX25519Shared(toBytes(args[0]), toBytes(args[1]));
      if (fn === "hkdf.sha256") {
        return cryptoHkdfSha256(toBytes(args[0]), toBytes(args[1]), toBytes(args[2]), Number(args[3] ?? 32));
      }
      if (fn === "scrypt") {
        return cryptoScrypt(toBytes(args[0]), toBytes(args[1]), Number(args[2] ?? 32), Number(args[3] ?? 16384));
      }
      if (fn === "base64Encode") {
        return Buffer.from(toText(args[0]), "utf8").toString("base64");
      }
      if (fn === "base64Decode") {
        return Buffer.from(toText(args[0]), "base64").toString("utf8");
      }
    }

    if (ns === "bytes") {
      if (fn === "hex.decode") return bytesHexDecode(toText(args[0]));
      if (fn === "base64.decode") return bytesBase64Decode(toText(args[0]), false);
      if (fn === "base64.url.decode") return bytesBase64Decode(toText(args[0]), true);
    }

    if (ns === "map") {
      if (fn === "new") return new VerinMapObj(0);
      if (fn === "lru") return new VerinMapObj(Number(args[0] ?? 64));
    }

    if (ns === "glob") {
      if (fn === "match") return globMatch(toText(args[0]), toText(args[1]));
      if (fn === "compile") return { __ssGlob: true, pattern: toText(args[0]) };
    }

    if (ns === "path") {
      if (fn === "norm") return pathNorm(toText(args[0]));
      if (fn === "join") return pathJoin(toText(args[0]), toText(args[1]));
      if (fn === "dir") return pathDir(toText(args[0]));
      if (fn === "base") return pathBase(toText(args[0]));
      if (fn === "ext") return pathExt(toText(args[0]));
    }

    if (ns === "ip") {
      if (fn === "parse") return ipParse(toText(args[0]));
      if (fn === "cidr.has") return ipCidrHas(toText(args[0]), toText(args[1]));
      if (fn === "is.private") return ipIsPrivate(toText(args[0]));
      if (fn === "is.loopback") return ipIsLoopback(toText(args[0]));
    }

    if (ns === "web") {
      const checkWebHostAllowed = (urlStr: string) => {
        const attWeb = options.capAttenuation?.webAllow;
        if (attWeb !== undefined) {
          if (!attWeb.some((pat) => globMatch(pat, urlStr))) {
            throw new Error(`Capability denied: URL '${urlStr}' blocked by 'under caps(web: web.allow(...))'`);
          }
        }
        if (webAllowedHosts === null) return;
        let host = "";
        try {
          host = new URL(urlStr).hostname.toLowerCase();
        } catch {
          throw new Error(`Capability denied: invalid URL '${urlStr}' under 'with caps(web: ...)'`);
        }
        if (!webAllowedHosts.has(host)) {
          throw new Error(`Capability denied: host '${host}' blocked by 'under caps(web: ...)'`);
        }
      };
      const unwrapHeaders = (opts: any) => {
        if (!opts || typeof opts !== "object" || !opts.headers || typeof opts.headers !== "object") return opts;
        const cleanHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(opts.headers as Record<string, unknown>)) {
          cleanHeaders[k] = v instanceof SecretHandle ? v.revealForAuthorizedSink() : String(v);
        }
        return { ...opts, headers: cleanHeaders };
      };
      if (fn === "get") {
        checkWebHostAllowed(String(args[0]));
        const res = syncWebRequest("GET", String(args[0]), undefined, unwrapHeaders(args[1]), options.webPolicy, options.webMocks);
        return { ok: res.ok, status: res.status, headers: res.headers, text: res.text, json: res.json };
      }
      if (fn === "get.stream") {
        checkWebHostAllowed(String(args[0]));
        return webGetStream(String(args[0]), unwrapHeaders(args[1]), options.webPolicy, options.webMocks);
      }
      if (fn === "post" || fn === "put" || fn === "patch") {
        checkWebHostAllowed(String(args[0]));
        const res = syncWebRequest(fn.toUpperCase(), String(args[0]), args[1], unwrapHeaders(args[2]), options.webPolicy, options.webMocks);
        return { ok: res.ok, status: res.status, headers: res.headers, text: res.text, json: res.json };
      }
      if (fn === "delete") {
        checkWebHostAllowed(String(args[0]));
        const res = syncWebRequest("DELETE", String(args[0]), undefined, unwrapHeaders(args[1]), options.webPolicy, options.webMocks);
        return { ok: res.ok, status: res.status, headers: res.headers, text: res.text, json: res.json };
      }
      if (fn === "request") {
        const cfg = unwrapHeaders(args[0] ?? {});
        checkWebHostAllowed(String(cfg.url ?? ""));
        const res = syncWebRequest(
          String(cfg.method ?? "GET"),
          String(cfg.url ?? ""),
          cfg.body,
          cfg,
          options.webPolicy,
          options.webMocks,
        );
        return { ok: res.ok, status: res.status, headers: res.headers, text: res.text, json: res.json };
      }
    }

    if (ns === "sql") {
      const db = getSql();
      if (fn === "exec") return db.exec(String(args[0]), Array.isArray(args[1]) ? args[1] : args.slice(1));
      if (fn === "query") return db.query(String(args[0]), Array.isArray(args[1]) ? args[1] : args.slice(1));
      if (fn === "one") return db.one(String(args[0]), Array.isArray(args[1]) ? args[1] : args.slice(1));
    }

    if (ns === "kv") {
      const kv = getKv();
      if (fn === "get") return kv.get(String(args[0]), args[1] ?? null);
      if (fn === "set") return kv.set(String(args[0]), args[1]);
      if (fn === "del") return kv.del(String(args[0]));
      if (fn === "has") return kv.has(String(args[0]));
      if (fn === "keys") return kv.keys(args[0] !== undefined ? String(args[0]) : "");
      if (fn === "incr") return kv.incr(String(args[0]), args[1] !== undefined ? Number(args[1]) : 1);
    }

    if (ns === "proc") {
      if (fn === "exec") {
        const bin = String(args[0] ?? "");
        const argvExtra = Array.isArray(args[1]) ? args[1].map(String) : [];
        const attSh = options.capAttenuation?.shAllow;
        if (attSh !== undefined) {
          const execBase = basename(bin);
          const allowed = attSh.some((pat) =>
            pat.includes("/") ? globMatch(pat, bin) : (bin === pat || execBase === pat || globMatch(pat, execBase)),
          );
          if (!allowed) {
            return {
              ok: false,
              code: -1,
              exitCode: -1,
              stdout: "",
              stderr: `Capability denied: shell command '${bin}' blocked by 'under caps(sh: sh.allow(...))'`,
              reason: "denied",
            };
          }
        }
        let stdinText: string | undefined;
        let optsRec: Record<string, unknown> | undefined;
        if (args[2] !== undefined && args[2] !== null) {
          if (typeof args[2] === "object" && !Array.isArray(args[2])) {
            optsRec = args[2] as Record<string, unknown>;
          } else {
            stdinText = toText(args[2]);
          }
        }
        if (args[3] !== undefined && args[3] !== null && typeof args[3] === "object" && !Array.isArray(args[3])) {
          optsRec = args[3] as Record<string, unknown>;
        }
        let timeoutMs: number | undefined;
        if (optsRec) {
          const tv = optsRec.timeout ?? optsRec.timeoutMs;
          if (typeof tv === "number" && tv > 0) timeoutMs = tv;
        }
        if (deadlineMs !== Infinity) {
          const rem = deadlineMs - Date.now();
          if (rem <= 0) {
            return { ok: false, code: -1, exitCode: -1, stdout: "", stderr: "", reason: "timeout" };
          }
          timeoutMs = timeoutMs !== undefined ? Math.min(timeoutMs, rem) : rem;
        }
        const stderrTailBytes =
          optsRec && typeof (optsRec.stderrTail ?? optsRec.stderrTailBytes) === "number"
            ? Number(optsRec.stderrTail ?? optsRec.stderrTailBytes)
            : options.stderrTailBytes;
        const killGraceMs =
          optsRec && typeof (optsRec.graceMs ?? optsRec.killGraceMs) === "number"
            ? Number(optsRec.graceMs ?? optsRec.killGraceMs)
            : options.killGraceMs;
        return runShellSync({
          cmd: bin,
          args: argvExtra,
          cwd: cwdStack[cwdStack.length - 1],
          stdin: stdinText,
          timeoutMs,
          stderrTailBytes,
          killGraceMs,
          cancelFlag: options.cancelFlag,
        });
      }
    }

    if (ns === "git") {
      const cwd = cwdStack[cwdStack.length - 1];
      if (fn === "status") return gitStatus(cwd);
      if (fn === "diff") {
        const gitArgs =
          args[0] !== undefined && args[1] !== undefined
            ? ["diff", String(args[0]), String(args[1])]
            : args[0] !== undefined
              ? ["diff", String(args[0])]
              : ["diff"];
        return gitExec(cwd, gitArgs);
      }
      if (fn === "log") return gitLog(cwd, args[0] !== undefined ? Number(args[0]) : 10);
      if (fn === "branch") return gitExec(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
      if (fn === "sha") return gitExec(cwd, ["rev-parse", String(args[0] ?? "HEAD")]).trim();
    }

    if (ns === "clock") {
      const now = options.clockNow ? options.clockNow() : Date.now();
      if (fn === "now") return now;
      if (fn === "iso") return new Date(now).toISOString();
    }

    if (ns === "rand") {
      const activeRng = scopedRng ?? rng;
      if (fn === "float") return activeRng.nextFloat();
      if (fn === "int") return activeRng.nextInt(Number(args[0] ?? 0), Number(args[1] ?? 100));
      if (fn === "uuid") return activeRng.nextUuid();
    }

    if (ns === "json") {
      if (fn === "encode") {
        assertNotSecret(args[0]);
        return args[1] ? JSON.stringify(args[0], null, 2) : JSON.stringify(args[0]);
      }
      if (fn === "decode") {
        try {
          return JSON.parse(toText(args[0]));
        } catch {
          return null;
        }
      }
    }

    if (ns === "data") {
      if (fn === "csv") return parseCsv(toText(args[0]));
      if (fn === "ndjson") {
        return toText(args[0])
          .replace(/\r\n/g, "\n")
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      }
    }

    if (ns === "math") {
      if (fn === "abs") return Math.abs(Number(args[0]));
      if (fn === "floor") return Math.floor(Number(args[0]));
      if (fn === "ceil") return Math.ceil(Number(args[0]));
      if (fn === "round") {
        const x = Number(args[0]);
        if (args.length >= 2 && args[1] != null) {
          const d = Math.trunc(Number(args[1]));
          if (d > 0 && d <= 15) {
            const p = Math.pow(10, d);
            return Math.round(x * p) / p;
          }
        }
        return Math.round(x);
      }
      if (fn === "min") return Math.min(...args.map(Number));
      if (fn === "max") return Math.max(...args.map(Number));
      if (fn === "pow") return Math.pow(Number(args[0]), Number(args[1]));
      if (fn === "bxor") return ((Number(args[0]) | 0) ^ (Number(args[1]) | 0)) >>> 0;
      if (fn === "band") return ((Number(args[0]) | 0) & (Number(args[1]) | 0)) >>> 0;
      if (fn === "bor") return ((Number(args[0]) | 0) | (Number(args[1]) | 0)) >>> 0;
      if (fn === "bshl") return ((Number(args[0]) | 0) << (Number(args[1]) & 31)) >>> 0;
      if (fn === "bshr") return ((Number(args[0]) >>> 0) >>> (Number(args[1]) & 31)) >>> 0;
      if (fn === "imul") return Math.imul(Number(args[0]) | 0, Number(args[1]) | 0) >>> 0;
      if (fn === "uadd") return ((Number(args[0]) | 0) + (Number(args[1]) | 0)) >>> 0;
      if (fn === "rotl") {
        const x = Number(args[0]) >>> 0;
        const r = Number(args[1]) & 31;
        return ((x << r) | (x >>> ((32 - r) & 31))) >>> 0;
      }
    }

    if (ns === "stream") {
      if (fn === "from") return toStream(args[0]);
      if (fn === "range") {
        const start = Number(args[0] ?? 0);
        const end = Number(args[1] ?? start);
        const a = args.length >= 2 ? start : 0;
        const b = args.length >= 2 ? end : start;
        return new StreamHandle<number>(function* () {
          for (let i = a; i < b; i++) yield i;
        });
      }
      const src = toStream(args[0]);
      switch (fn) {
        case "lines": return streamLines(src);
        case "chunks": return streamChunks(src, Number(args[1] ?? 65536));
        case "gzip": return streamGzip(src);
        case "gunzip": return streamGunzip(src);
        case "decode": {
          const spec = frameByName.get(String(args[1]));
          if (!spec) throw new Error(`Unknown frame '${args[1]}'`);
          return streamDecodeFrames(src, spec);
        }
        case "encode": {
          const spec = frameByName.get(String(args[1]));
          if (!spec) throw new Error(`Unknown frame '${args[1]}'`);
          return streamEncodeFrames(src, spec);
        }
        case "parse": {
          const gram = grammarByName.get(String(args[1]));
          if (!gram) throw new Error(`Unknown grammar '${args[1]}'`);
          return streamParseGrammar(src, gram);
        }
        case "batch": return streamBatch(src, Number(args[1] ?? 10));
        case "ndjson": return streamNdjson(src);
        case "collect": return src.collect();
        case "count": return src.count();
        case "discard": {
          for (const _ of src) { /* drain */ }
          return null;
        }
        case "last": return src.last(Number(args[1] ?? 1));
      }
    }

    if (ns === "machine_source") {
      const mMeta = manifest.machines?.find((m) => m.name === fn);
      const b64 = manifest.machineWasms?.[fn];
      if (!mMeta || !b64) throw new Error(`Compiled machine '${fn}' not found in manifest`);
      const subWasm = new Uint8Array(Buffer.from(b64, "base64"));
      const subInputs: Record<string, unknown> = {};
      mMeta.params.forEach((p, idx) => { subInputs[p] = args[idx]; });
      return new StreamHandle<unknown>(function* () {
        let cur = initMachine(subWasm, subInputs, options);
        for (const em of cur.emits) if (em.port === "out") yield em.args[0];
        while (!cur.done) {
          cur = stepMachine(subWasm, cur.snapshot, { name: "pull" }, options);
          for (const em of cur.emits) if (em.port === "out") yield em.args[0];
          if (!cur.ok) break;
        }
      });
    }

    if (ns === "machine_stage") {
      const mMeta = manifest.machines?.find((m) => m.name === fn);
      const b64 = manifest.machineWasms?.[fn];
      if (!mMeta || !b64) throw new Error(`Compiled machine '${fn}' not found in manifest`);
      const subWasm = new Uint8Array(Buffer.from(b64, "base64"));
      const upstream = toStream(args[0]);
      const subInputs: Record<string, unknown> = {};
      mMeta.params.forEach((p, idx) => { subInputs[p] = args[idx + 1]; });

      if (mMeta.contract === "Sink") {
        let cur = initMachine(subWasm, subInputs, options);
        for (const item of upstream) {
          if (cur.done) break;
          cur = stepMachine(subWasm, cur.snapshot, { name: "item", args: [item] }, options);
        }
        if (!cur.done) {
          cur = stepMachine(subWasm, cur.snapshot, { name: "eof" }, options);
        }
        return cur.output;
      }

      // Default: `: Transform` lazy pull-based WASM stream transform!
      return new StreamHandle<unknown>(function* () {
        let cur = initMachine(subWasm, subInputs, options);
        for (const em of cur.emits) if (em.port === "out") yield em.args[0];
        for (const item of upstream) {
          if (cur.done) break;
          cur = stepMachine(subWasm, cur.snapshot, { name: "item", args: [item] }, options);
          for (const em of cur.emits) if (em.port === "out") yield em.args[0];
        }
        if (!cur.done) {
          cur = stepMachine(subWasm, cur.snapshot, { name: "eof" }, options);
          for (const em of cur.emits) if (em.port === "out") yield em.args[0];
        }
      }, upstream.stats);
    }

    if (ns === "frame") {
      const spec = frameByName.get(String(args[0]));
      if (!spec) throw new Error(`Unknown frame '${args[0]}'`);
      if (fn === "encode") return encodeFrame(spec, args[1] ?? {});
      if (fn === "decode") {
        const raw = args[1] instanceof Uint8Array ? args[1] : new TextEncoder().encode(String(args[1] ?? ""));
        return decodeFrame(spec, raw);
      }
    }

    if (ns === "os") {
      if (fn === "args") {
        return options.args ? [...options.args] : [];
      }
      if (fn === "exe") {
        return options.exe ?? "verin";
      }
      if (fn === "cwd") {
        return cwd;
      }
      if (fn === "env") {
        const key = toText(args[0]);
        return options.env && Object.prototype.hasOwnProperty.call(options.env, key) ? String(options.env[key]) : "";
      }
      if (fn === "hostname") {
        return "verin-sandbox";
      }
      if (fn === "stdout" || fn === "stderr") {
        const chunk = toText(args[0]);
        ptyBuf += chunk;
        options.onPtyWrite?.(chunk);
        return null;
      }
    }

    if (ns === "pty") {
      if (fn === "write") {
        const chunk = toText(args[0]);
        ptyBuf += chunk;
        options.onPtyWrite?.(chunk);
        return null;
      }
      if (fn === "write.stream") {
        const src = toStream(args[0]);
        let count = 0;
        for (const item of src) {
          const chunk = toText(item);
          ptyBuf += chunk;
          options.onPtyWrite?.(chunk);
          count++;
        }
        return { ok: true, chunks: count };
      }
      if (fn === "writeln") {
        const chunk = toText(args[0]) + "\n";
        ptyBuf += chunk;
        options.onPtyWrite?.(chunk);
        return null;
      }
    }

    if (ns === "fs") {
      if (fsMode === "none") {
        throw new Error(`Capability denied: fs.${fn} blocked by 'under caps(fs: "none")'`);
      }
      if (
        fsMode === "ro" &&
        (fn === "write" || fn === "write.stream" || fn === "edit" || fn === "mkdir" || fn === "remove" || fn === "append")
      ) {
        throw new Error(`Capability denied: fs.${fn} blocked by 'under caps(fs: "ro")'`);
      }
      if (fn === "read") {
        const reqPath = String(args[0]);
        const vfs = options.virtualFiles;
        if (vfs && Object.prototype.hasOwnProperty.call(vfs, reqPath)) {
          const entry = vfs[reqPath];
          const text = typeof entry === "function" ? entry() : entry;
          return { path: reqPath, text, lines: text.split("\n").length, bytes: Buffer.byteLength(text, "utf8") };
        }
        const full = resolveConfinedPath(reqPath);
        const text = readFileSync(full, "utf8");
        return { path: reqPath, text, lines: text.split("\n").length, bytes: Buffer.byteLength(text, "utf8") };
      }
      if (fn === "read.stream") {
        const full = resolveConfinedPath(String(args[0]));
        const opts = (args[1] && typeof args[1] === "object" ? args[1] : {}) as { chunkSize?: number };
        return createFileReadStream(full, opts.chunkSize ?? 65536);
      }
      if (fn === "read.batch") {
        const paths = (Array.isArray(args[0]) ? args[0] : []) as string[];
        const ok: Array<{ input: string; value: unknown }> = [];
        const failed: Array<{ input: string; error: string }> = [];
        for (const p of paths) {
          try {
            const full = resolveConfinedPath(String(p));
            const text = readFileSync(full, "utf8");
            ok.push({ input: String(p), value: { path: String(p), text, lines: text.split("\n").length, bytes: Buffer.byteLength(text, "utf8") } });
          } catch (e: any) {
            failed.push({ input: String(p), error: e?.message ?? String(e) });
          }
        }
        return { ok, failed };
      }
      if (fn === "write") {
        const full = resolveConfinedPath(String(args[0]));
        backupFileForTx(full);
        writeFileSync(full, toText(args[1]), "utf8");
        return { ok: true, path: String(args[0]) };
      }
      if (fn === "write.stream") {
        // When piped: source | fs.write.stream(path) -> args = [source, path]
        const src = args[0];
        const pathArg = String(args[1]);
        const full = resolveConfinedPath(pathArg);
        backupFileForTx(full);
        const res = writeStreamToFile(src, full);
        return { ok: true, path: pathArg, bytes: res.bytes };
      }
      if (fn === "edit") {
        const full = resolveConfinedPath(String(args[0]));
        backupFileForTx(full);
        const oldStr = toText(args[1]);
        const newStr = toText(args[2]);
        const src = readFileSync(full, "utf8");
        if (!src.includes(oldStr)) throw new Error(`fs.edit target not found in ${args[0]}`);
        writeFileSync(full, src.replace(oldStr, newStr), "utf8");
        return { ok: true, replaced: 1 };
      }
      if (fn === "list") {
        const full = resolveConfinedPath(String(args[0] ?? "."));
        return readdirSync(full).map((name) => {
          const st = statSync(join(full, name));
          return { name, kind: st.isDirectory() ? "dir" : "file", size: st.size };
        });
      }
      if (fn === "glob") {
        const base = cwdStack[cwdStack.length - 1];
        const rawPats: string[] = [];
        for (const a of args) {
          if (Array.isArray(a)) {
            for (const x of a) if (x != null) rawPats.push(String(x));
          } else if (a != null) {
            rawPats.push(String(a));
          }
        }
        const pats = rawPats.length > 0 ? rawPats : ["**/*"];
        if (pats.length === 1) {
          const pat = pats[0].replace(/^(?:\.\/)+/, "");
          return fsGlob(base, pat || "**/*");
        }
        const seen = new Set<string>();
        for (const raw of pats) {
          const pat = raw.replace(/^(?:\.\/)+/, "");
          for (const hit of fsGlob(base, pat || "**/*")) seen.add(hit);
        }
        return Array.from(seen).sort();
      }
      if (fn === "glob.batch") {
        const base = cwdStack[cwdStack.length - 1];
        const pats: string[] = [];
        for (const a of args) {
          if (Array.isArray(a)) {
            for (const x of a) if (x != null) pats.push(String(x));
          } else if (a != null) {
            pats.push(String(a));
          }
        }
        const ok: Array<{ input: string; value: string[] }> = [];
        const failed: Array<{ input: string; error: string }> = [];
        for (const p of pats) {
          try {
            const pat = p.replace(/^(?:\.\/)+/, "");
            ok.push({ input: p, value: fsGlob(base, pat || "**/*") });
          } catch (e: any) {
            failed.push({ input: p, error: e?.message ?? String(e) });
          }
        }
        return { ok, failed };
      }
      if (fn === "exists") {
        return fsStatInfo(resolveConfinedPath(String(args[0]))).exists;
      }
      if (fn === "stat") {
        return fsStatInfo(resolveConfinedPath(String(args[0])));
      }
      if (fn === "mkdir") {
        return fsMkdir(resolveConfinedPath(String(args[0])));
      }
      if (fn === "remove") {
        const full = resolveConfinedPath(String(args[0]));
        backupFileForTx(full);
        return fsRemove(full);
      }
      if (fn === "append") {
        const full = resolveConfinedPath(String(args[0]));
        backupFileForTx(full);
        return fsAppend(full, toText(args[1]));
      }
    }

    if (ns === "parse" && fn === "prefix") {
      const text = toText(args[0]);
      const gramName = String(args[1] ?? "");
      const gram = grammarByName.get(gramName);
      if (!gram) throw new Error(`Unknown grammar '${gramName}'`);
      const r = parseWithGrammar(gram, text, false);
      if (!r.ok) return { ok: false, needMore: r.needMore, error: r.error };
      return { ok: true, ...r.fields, matched: r.matched, consumed: r.consumed, rest: text.slice(r.consumed) };
    }

    if (ns === "str") {
      if (fn === "builder") return { __ssStrBuf: true, parts: [] as string[] };
      if (fn === "from.utf8" || fn === "from.ascii") {
        const b = args[0];
        if (b instanceof Uint8Array) return new TextDecoder("utf-8").decode(b);
        if (Array.isArray(b)) return String.fromCharCode(...b.map((x) => Number(x) & 0xff));
        return toText(b);
      }
    }

    if (ns === "pipe" || ns === "method" || ns === "builtin") {
      if (ns === "builtin" && fn === "bitset") {
        return new VerinBitSetObj(Number(args[0] ?? 0));
      }
      const target = args[0];
      if (target && typeof target === "object" && (target as any).__ssGlob && fn === "match") {
        return globMatch(String((target as any).pattern ?? ""), toText(args[1]));
      }
      if (target instanceof VerinMapObj) {
        if (fn === "get") return target.get(toText(args[1]));
        if (fn === "peek") return target.peek(toText(args[1]));
        if (fn === "set") return target.set(toText(args[1]), args[2]);
        if (fn === "del") return target.del(toText(args[1]));
        if (fn === "has") return target.has(toText(args[1]));
        if (fn === "evict") return target.evict();
        if (fn === "keys") return target.keys();
      }
      if (target instanceof VerinBitSetObj) {
        if (fn === "set") return target.set(Number(args[1] ?? 0));
        if (fn === "clear") return target.clear(Number(args[1] ?? 0));
        if (fn === "test") return target.test(Number(args[1] ?? 0));
        if (fn === "count") return target.count();
        if (fn === "first.one") return target.firstOne();
        if (fn === "first.zero") return target.firstZero();
        if (fn === "and" && args[1] instanceof VerinBitSetObj) return target.and(args[1]);
        if (fn === "or" && args[1] instanceof VerinBitSetObj) return target.or(args[1]);
      }
      if (typeof target === "number" && fn.startsWith("is.")) {
        const b = Math.trunc(target);
        if (fn === "is.digit") return u8IsDigit(b);
        if (fn === "is.hex") return u8IsHex(b);
        if (fn === "is.alpha") return u8IsAlpha(b);
        if (fn === "is.alnum") return u8IsAlnum(b);
        if (fn === "is.ws") return u8IsWs(b);
        if (fn === "is.ascii") return u8IsAscii(b);
      }
      // Extended Cursor scanners operating directly on WASM linear-memory Cursor header!
      const lmCurPtr = target && typeof target === "object" ? lmPtrOf.get(target as object) : undefined;
      if (lmCurPtr !== undefined) {
        const { u8, dv } = getLmView();
        const kind = dv.getInt32(lmCurPtr, true);
        if (kind === 3) {
          let pos = dv.getInt32(lmCurPtr + 4, true);
          const len = dv.getInt32(lmCurPtr + 8, true);
          const dp = dv.getInt32(lmCurPtr + 12, true);
          if (fn === "take.digits") {
            const start = pos;
            while (pos < len && u8[dp + pos] >= 48 && u8[dp + pos] <= 57) pos++;
            dv.setInt32(lmCurPtr + 4, pos, true);
            return decoder.decode(u8.subarray(dp + start, dp + pos));
          }
          if (fn === "take.ident") {
            const start = pos;
            if (pos < len && (u8IsAlpha(u8[dp + pos]) || u8[dp + pos] === 95)) {
              pos++;
              while (pos < len && (u8IsAlnum(u8[dp + pos]) || u8[dp + pos] === 95)) pos++;
            }
            dv.setInt32(lmCurPtr + 4, pos, true);
            return decoder.decode(u8.subarray(dp + start, dp + pos));
          }
          if (fn === "take.until.any") {
            const setB = toBytes(args[1]);
            const tbl = new Uint8Array(256);
            for (let i = 0; i < setB.length; i++) tbl[setB[i]] = 1;
            const start = pos;
            while (pos < len && !tbl[u8[dp + pos]]) pos++;
            dv.setInt32(lmCurPtr + 4, pos, true);
            return decoder.decode(u8.subarray(dp + start, dp + pos));
          }
          if (fn === "skip.while.in") {
            const setB = toBytes(args[1]);
            const tbl = new Uint8Array(256);
            for (let i = 0; i < setB.length; i++) tbl[setB[i]] = 1;
            const start = pos;
            while (pos < len && tbl[u8[dp + pos]]) pos++;
            dv.setInt32(lmCurPtr + 4, pos, true);
            return pos - start;
          }
          if (fn === "read.u64.dec") {
            if (pos >= len || u8[dp + pos] < 48 || u8[dp + pos] > 57) return null;
            let acc = 0n;
            while (pos < len && u8[dp + pos] >= 48 && u8[dp + pos] <= 57) {
              acc = acc * 10n + BigInt(u8[dp + pos++] - 48);
            }
            dv.setInt32(lmCurPtr + 4, pos, true);
            return Number(acc);
          }
          if (fn === "read.u64.hex") {
            const hx = (c: number) => (c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1);
            if (pos >= len || hx(u8[dp + pos]) < 0) return null;
            let acc = 0n;
            while (pos < len) {
              const d = hx(u8[dp + pos]);
              if (d < 0) break;
              acc = (acc << 4n) | BigInt(d);
              pos++;
            }
            dv.setInt32(lmCurPtr + 4, pos, true);
            return Number(acc);
          }
          if (fn === "read.uleb128" || fn === "read.varint" || fn === "read.zigzag") {
            const saved = pos;
            let acc = 0n;
            let shift = 0n;
            let ok = false;
            while (pos < len && shift < 64n) {
              const b = u8[dp + pos++];
              acc |= BigInt(b & 0x7f) << shift;
              if ((b & 0x80) === 0) { ok = true; break; }
              shift += 7n;
            }
            if (!ok) { dv.setInt32(lmCurPtr + 4, saved, true); return null; }
            dv.setInt32(lmCurPtr + 4, pos, true);
            if (fn === "read.zigzag") {
              const s = (acc >> 1n) ^ -(acc & 1n);
              return Number(s);
            }
            return Number(acc);
          }
          if (fn === "read.bits") {
            const nbits = Math.trunc(Number(args[1] ?? 0));
            if (nbits <= 0 || nbits > 53) return null;
            let bitOff = dv.getInt32(lmCurPtr + 16, true) & 7;
            const avail = (len - pos) * 8 - bitOff;
            if (nbits > avail) return null;
            let acc = 0;
            for (let i = 0; i < nbits; i++) {
              const bit = (u8[dp + pos] >>> (7 - bitOff)) & 1;
              acc = acc * 2 + bit;
              bitOff++;
              if (bitOff === 8) { bitOff = 0; pos++; }
            }
            dv.setInt32(lmCurPtr + 4, pos, true);
            dv.setInt32(lmCurPtr + 16, bitOff, true);
            return acc;
          }
        } else if (kind === 1) {
          // Mutating linear-memory TypedBuf operations (`copy`, `push.uleb128/varint/zigzag`, `heap.push/pop`)
          const tlen = dv.getInt32(lmCurPtr + 4, true);
          const tcap = dv.getInt32(lmCurPtr + 8, true);
          const tek = dv.getInt32(lmCurPtr + 12, true);
          const tdp = dv.getInt32(lmCurPtr + 16, true);
          const esz = tek <= 1 || tek === 10 ? 1 : tek <= 3 ? 2 : tek === 6 || tek === 7 || tek === 9 ? 8 : 4;
          const lmReadNum = (i: number): number => {
            const off = tdp + i * esz;
            if (tek === 0) return u8[off];
            if (tek === 1) return dv.getInt8(off);
            if (tek === 2) return dv.getUint16(off, true);
            if (tek === 3) return dv.getInt16(off, true);
            if (tek === 4) return dv.getUint32(off, true);
            if (tek === 5) return dv.getInt32(off, true);
            if (tek === 6) return Number(dv.getBigUint64(off, true));
            if (tek === 7) return Number(dv.getBigInt64(off, true));
            if (tek === 8) return dv.getFloat32(off, true);
            return dv.getFloat64(off, true);
          };
          const lmWriteNum = (i: number, v: number): void => {
            const { u8: u8w, dv: dvw } = getLmView();
            const dp2 = dvw.getInt32(lmCurPtr + 16, true);
            const off = dp2 + i * esz;
            if (tek === 0) u8w[off] = v & 0xff;
            else if (tek === 1) dvw.setInt8(off, v);
            else if (tek === 2) dvw.setUint16(off, v, true);
            else if (tek === 3) dvw.setInt16(off, v, true);
            else if (tek === 4) dvw.setUint32(off, v >>> 0, true);
            else if (tek === 5) dvw.setInt32(off, v | 0, true);
            else if (tek === 6) dvw.setBigUint64(off, BigInt(Math.max(0, Math.trunc(v))), true);
            else if (tek === 7) dvw.setBigInt64(off, BigInt(Math.trunc(v)), true);
            else if (tek === 8) dvw.setFloat32(off, v, true);
            else dvw.setFloat64(off, v, true);
          };
          const lmEnsureCap = (need: number): void => {
            const curCap = getLmView().dv.getInt32(lmCurPtr + 8, true);
            if (need <= curCap) return;
            const ncap = Math.max(need, curCap > 0 ? curCap * 2 : 16);
            const ndp = lmAllocFn!(ncap * esz);
            const { u8: u8w, dv: dvw } = getLmView();
            const oldDp = dvw.getInt32(lmCurPtr + 16, true);
            const curLen = dvw.getInt32(lmCurPtr + 4, true);
            if (curLen > 0) u8w.copyWithin(ndp, oldDp, oldDp + curLen * esz);
            dvw.setInt32(lmCurPtr + 8, ncap, true);
            dvw.setInt32(lmCurPtr + 16, ndp, true);
          };
          if (fn === "copy" && tek === 0) {
            const dstOff = Math.trunc(Number(args[1] ?? 0));
            const srcB = toBytes(args[2]);
            const srcOff = Math.trunc(Number(args[3] ?? 0));
            const reqLen = args[4] !== undefined ? Math.trunc(Number(args[4])) : undefined;
            return bytesCopy(u8.subarray(tdp, tdp + tlen), dstOff, srcB, srcOff, reqLen);
          }
          if ((fn === "push.uleb128" || fn === "push.varint" || fn === "push.zigzag") && tek === 0) {
            const enc = fn === "push.zigzag" ? encodeZigzag(Number(args[1] ?? 0)) : encodeUleb128(Number(args[1] ?? 0));
            lmEnsureCap(tlen + enc.length);
            const { u8: u8w, dv: dvw } = getLmView();
            const dp2 = dvw.getInt32(lmCurPtr + 16, true);
            for (let i = 0; i < enc.length; i++) u8w[dp2 + tlen + i] = enc[i];
            dvw.setInt32(lmCurPtr + 4, tlen + enc.length, true);
            return decodeLm(lmCurPtr);
          }
          if (fn === "heap.push") {
            const val = Number(args[1] ?? 0);
            lmEnsureCap(tlen + 1);
            getLmView().dv.setInt32(lmCurPtr + 4, tlen + 1, true);
            lmWriteNum(tlen, val);
            let i = tlen;
            while (i > 0) {
              const p = (i - 1) >>> 1;
              const pv = lmReadNum(p);
              const iv = lmReadNum(i);
              if (pv <= iv) break;
              lmWriteNum(p, iv);
              lmWriteNum(i, pv);
              i = p;
            }
            return decodeLm(lmCurPtr);
          }
          if (fn === "heap.pop") {
            if (tlen === 0) return null;
            const top = lmReadNum(0);
            const nlen = tlen - 1;
            const last = lmReadNum(nlen);
            getLmView().dv.setInt32(lmCurPtr + 4, nlen, true);
            if (nlen > 0) {
              lmWriteNum(0, last);
              let i = 0;
              while (true) {
                let best = i;
                const l = i * 2 + 1;
                const r = l + 1;
                if (l < nlen && lmReadNum(l) < lmReadNum(best)) best = l;
                if (r < nlen && lmReadNum(r) < lmReadNum(best)) best = r;
                if (best === i) break;
                const bv = lmReadNum(best);
                const iv = lmReadNum(i);
                lmWriteNum(i, bv);
                lmWriteNum(best, iv);
                i = best;
              }
            }
            return top;
          }
        }
      }
      // Generic `push` / `pop` / `bsearch` / `heap.push` / `heap.pop` on JS arrays
      if (Array.isArray(target)) {
        if (fn === "push") { target.push(args[1]); return target; }
        if (fn === "pop") return target.length > 0 ? target.pop() : null;
        if (fn === "swap") {
          const i = Number(args[1] ?? 0) | 0;
          const j = Number(args[2] ?? 0) | 0;
          const ii = i < 0 ? target.length + i : i;
          const jj = j < 0 ? target.length + j : j;
          if (ii >= 0 && ii < target.length && jj >= 0 && jj < target.length) {
            const tmp = target[ii];
            target[ii] = target[jj];
            target[jj] = tmp;
          }
          return target;
        }
        if (fn === "fill") {
          for (let i = 0; i < target.length; i++) target[i] = args[1];
          return target;
        }
        if (fn === "bsearch") return arrBsearch(target as number[], Number(args[1] ?? 0));
        if (fn === "heap.push") return arrHeapPush(target as number[], Number(args[1] ?? 0));
        if (fn === "heap.pop") return arrHeapPop(target as number[]);
      }
      // `bytes.*` methods (work on Uint8Array, linear-memory u8[], and strings for crc/hex/base64/xor)
      const isByteTarget = target instanceof Uint8Array || (Array.isArray(target) && lmCurPtr !== undefined);
      if (isByteTarget) {
        const tb = toBytes(target);
        if (fn === "find") return bytesFind(tb, Number(args[1] ?? 0), Number(args[2] ?? 0));
        if (fn === "find.last") return bytesFindLast(tb, Number(args[1] ?? 0));
        if (fn === "count") return bytesCount(tb, Number(args[1] ?? 0));
        if (fn === "eq") return bytesEq(tb, toBytes(args[1]));
        if (fn === "cmp") return bytesCmp(tb, toBytes(args[1]));
        if (fn === "starts") return bytesStarts(tb, toBytes(args[1]));
        if (fn === "ends") return bytesEnds(tb, toBytes(args[1]));
        if (fn === "copy" && target instanceof Uint8Array) {
          return bytesCopy(target, Number(args[1] ?? 0), toBytes(args[2]), Number(args[3] ?? 0), args[4] !== undefined ? Number(args[4]) : undefined);
        }
      }
      if (isByteTarget || typeof target === "string") {
        if (fn === "find.bytes") return bytesFindBytes(toBytes(target), toBytes(args[1]), Number(args[2] ?? 0));
        if (fn === "find.any") return bytesFindAny(toBytes(target), toBytes(args[1]), Number(args[2] ?? 0));
        if (fn === "xor") return bytesXor(toBytes(target), toBytes(args[1]));
        if (fn === "hex.encode") return bytesHexEncode(toBytes(target));
        if (fn === "base64.encode") return bytesBase64Encode(toBytes(target), false);
        if (fn === "base64.url.encode") return bytesBase64Encode(toBytes(target), true);
        if (fn === "utf8.valid") return bytesUtf8Valid(toBytes(target));
        if (fn === "crc32") return bytesCrc32(toBytes(target));
        if (fn === "crc32c") return bytesCrc32c(toBytes(target));
        if (fn === "xxhash32") return bytesXxhash32(toBytes(target), Number(args[1] ?? 0));
        if (fn === "xxhash64") return bytesXxhash64Hex(toBytes(target), Number(args[1] ?? 0));
      }
      if (target && typeof target === "object" && (target as any).__ssStrBuf) {
        const parts = (target as { parts: string[] }).parts;
        if (fn === "push") { parts.push(toText(args[1] ?? "")); return target; }
        if (fn === "push.byte") { parts.push(String.fromCharCode(Number(args[1] ?? 0) & 0xff)); return target; }
        if (fn === "push.int") { parts.push(String(Math.trunc(Number(args[1] ?? 0)))); return target; }
        if (fn === "push.hex") { parts.push((Math.trunc(Number(args[1] ?? 0)) >>> 0).toString(16)); return target; }
        if (fn === "str") { return parts.join(""); }
      }
      // Support piping directly into a variable holding a StreamTap (e.g. `fs.read.stream(...) | hasher`)!
      if (ns === "pipe") {
        const bound = curLocals().get(fn) ?? snapshot.stateVars[fn] ?? snapshot.rootVars[fn];
        if (bound instanceof StreamTap) {
          return bound.attach(toStream(target));
        }
      }
      if (ns === "method" && fn === "digest" && target instanceof StreamTap) {
        return target.digest();
      }
      switch (fn) {
        case "parse": {
          const gramName = String(args[1] ?? "");
          const gram = grammarByName.get(gramName);
          if (!gram) throw new Error(`Unknown grammar '${gramName}'`);
          if (target instanceof StreamHandle) return streamParseGrammar(target, gram);
          if (Array.isArray(target)) {
            const parsed: Array<Record<string, string>> = [];
            for (const item of target) {
              const r = parseWithGrammar(gram, toText(item), true);
              if (r.ok) parsed.push({ ...r.fields, _matched: r.matched });
            }
            return parsed;
          }
          const r = parseWithGrammar(gram, toText(target), true);
          if (!r.ok) return { ok: false, needMore: r.needMore, error: r.error };
          return { ok: true, ...r.fields, _matched: r.matched };
        }
        case "lines":
          if (target instanceof StreamHandle) return streamLines(target);
          return toText(target).replace(/\r\n/g, "\n").split("\n").filter((l, i, arr) => !(i === arr.length - 1 && l === ""));
        case "trim":
          return toText(target).trim();
        case "toString":
          return toText(target);
        case "lines": {
          const s = toText(target);
          if (s.length === 0) return [];
          const raw = s.split("\n");
          if (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();
          return raw.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
        }
        case "chars":
          return Array.from(toText(target));
        case "starts":
          return toText(target).startsWith(String(args[1] ?? ""));
        case "ends":
          return toText(target).endsWith(String(args[1] ?? ""));
        case "grep": {
          const pat = String(args[1] ?? "");
          const re = new RegExp(pat);
          if (target instanceof StreamHandle) return target.filter((line) => re.test(toText(line)));
          if (Array.isArray(target)) return target.filter((line) => re.test(toText(line)));
          return toText(target).split("\n").filter((line) => re.test(line));
        }
        case "take":
        case "head": {
          const n = Number(args[1] ?? 10);
          if (target instanceof StreamHandle) return target.take(n);
          if (Array.isArray(target)) return target.slice(0, n);
          return toText(target).split("\n").slice(0, n).join("\n");
        }
        case "tail": {
          const n = Number(args[1] ?? 10);
          if (target instanceof StreamHandle) return target.last(n);
          if (Array.isArray(target)) return target.slice(-n);
          return toText(target).split("\n").slice(-n).join("\n");
        }
        case "first": {
          if (args[1] !== undefined) {
            const n = Number(args[1]);
            if (target instanceof StreamHandle) return target.take(n);
            if (Array.isArray(target)) return target.slice(0, n);
            return toText(target).split("\n").slice(0, n).join("\n");
          }
          if (target instanceof StreamHandle) {
            const got = target.take(1);
            return got.length > 0 ? got[0] : null;
          }
          if (Array.isArray(target)) return target.length > 0 ? target[0] : null;
          if (typeof target === "string") return target.length > 0 ? target[0] : null;
          return null;
        }
        case "last": {
          if (args[1] !== undefined) {
            const n = Number(args[1]);
            if (target instanceof StreamHandle) return target.last(n);
            if (Array.isArray(target)) return target.slice(-n);
            return toText(target).split("\n").slice(-n).join("\n");
          }
          if (target instanceof StreamHandle) {
            const got = target.last(1);
            return got.length > 0 ? got[got.length - 1] : null;
          }
          if (Array.isArray(target)) return target.length > 0 ? target[target.length - 1] : null;
          if (typeof target === "string") return target.length > 0 ? target[target.length - 1] : null;
          return null;
        }
        case "drop":
        case "skip": {
          const n = Number(args[1] ?? 0);
          if (target instanceof StreamHandle) return target.drop(n);
          return Array.isArray(target) ? target.slice(n) : toText(target).slice(n);
        }
        case "len":
        case "count":
          if (target instanceof StreamHandle) return target.count();
          if (Array.isArray(target) || typeof target === "string") return target.length;
          if (target && typeof target === "object" && !(target instanceof Uint8Array)) return Object.keys(target).length;
          return 0;
        case "json":
          return JSON.parse(toText(target));
        case "has":
          if (Array.isArray(target)) return target.includes(args[1]);
          if (target && typeof target === "object" && !(target instanceof Uint8Array)) {
            return Object.prototype.hasOwnProperty.call(target, String(args[1] ?? ""));
          }
          return toText(target).includes(String(args[1] ?? ""));
        case "push":
          if (Array.isArray(target)) {
            target.push(...args.slice(1));
            return target;
          }
          throw new Error("method.push requires a list receiver (use .push.byte(b) on bytes.builder())");
        case "indexOf":
        case "find": {
          const s = toText(target);
          const sub = String(args[1] ?? "");
          const from = args[2] !== undefined ? Number(args[2]) : 0;
          return s.indexOf(sub, from);
        }
        case "find.last": {
          const s = toText(target);
          const sub = String(args[1] ?? "");
          return s.lastIndexOf(sub);
        }
        case "charCode":
        case "byte": {
          const s = toText(target);
          const idx = Number(args[1] ?? 0);
          return idx >= 0 && idx < s.length ? s.charCodeAt(idx) : -1;
        }
        case "matches": {
          const s = toText(target);
          const pat = String(args[1] ?? "");
          return new RegExp(pat).test(s);
        }
        case "isInt":
        case "is.int":
          return /^-?\d+$/.test(toText(target));
        case "is.empty":
          return toText(target).length === 0;
        case "is.blank":
          return /^[ \t\n\r]*$/.test(toText(target));
        case "is.ascii": {
          const s = toText(target);
          for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) return false;
          return true;
        }
        case "eq.nocase":
          return toText(target).toLowerCase() === toText(args[1] ?? "").toLowerCase();
        case "has.bit":
          return (((Number(target) | 0) & (Number(args[1] ?? 0) | 0)) !== 0);
        case "has.any": {
          const s = toText(target);
          const needles = args[1];
          if (!Array.isArray(needles)) return false;
          for (const n of needles) {
            if (s.includes(toText(n))) return true;
          }
          return false;
        }
        case "starts.any": {
          const s = toText(target);
          const needles = args[1];
          if (!Array.isArray(needles)) return false;
          for (const n of needles) {
            if (s.startsWith(toText(n))) return true;
          }
          return false;
        }
        case "ends.any": {
          const s = toText(target);
          const needles = args[1];
          if (!Array.isArray(needles)) return false;
          for (const n of needles) {
            if (s.endsWith(toText(n))) return true;
          }
          return false;
        }
        case "trim.start":
          return toText(target).replace(/^[ \t\n\r]+/, "");
        case "trim.end":
          return toText(target).replace(/[ \t\n\r]+$/, "");
        case "strip.prefix": {
          const s = toText(target);
          const p = String(args[1] ?? "");
          return s.startsWith(p) ? s.slice(p.length) : null;
        }
        case "strip.suffix": {
          const s = toText(target);
          const suf = String(args[1] ?? "");
          return s.endsWith(suf) ? s.slice(0, s.length - suf.length) : null;
        }
        case "parse.i64": {
          const s = toText(target);
          if (!/^[+-]?\d+$/.test(s)) return null;
          return Number(s);
        }
        case "parse.u64": {
          const s = toText(target);
          if (!/^\d+$/.test(s)) return null;
          return Number(s);
        }
        case "parse.f64": {
          const s = toText(target);
          if (!s.length || /^\s|\s$/.test(s)) return null;
          const v = Number(s);
          return Number.isFinite(v) ? v : null;
        }
        case "parse.hex": {
          const s = toText(target).replace(/^0[xX]/, "");
          if (!/^[0-9A-Fa-f]+$/.test(s)) return null;
          return parseInt(s, 16);
        }
        case "uriEncode":
        case "uri.encode":
          return encodeURIComponent(toText(target));
        case "uriDecode":
        case "uri.decode": {
          const s = toText(target);
          try { return decodeURIComponent(s); } catch { return s; }
        }
        case "set": {
          const key = String(args[1] ?? "");
          if (key === "__proto__" || key === "constructor" || key === "prototype") {
            return target && typeof target === "object" ? { ...(target as Record<string, unknown>) } : {};
          }
          const copy: Record<string, unknown> =
            target && typeof target === "object" && !Array.isArray(target)
              ? { ...(target as Record<string, unknown>) }
              : {};
          copy[key] = args[2];
          return copy;
        }
        case "del": {
          const key = String(args[1] ?? "");
          const copy: Record<string, unknown> =
            target && typeof target === "object" && !Array.isArray(target)
              ? { ...(target as Record<string, unknown>) }
              : {};
          delete copy[key];
          return copy;
        }
        case "before": {
          const s = toText(target);
          const d = String(args[1] ?? "");
          const idx = s.indexOf(d);
          return idx >= 0 ? s.slice(0, idx) : s;
        }
        case "after": {
          const s = toText(target);
          const d = String(args[1] ?? "");
          const idx = s.indexOf(d);
          return idx >= 0 ? s.slice(idx + d.length) : "";
        }
        case "slice": {
          const start = Number(args[1] ?? 0);
          const end = args[2] !== undefined ? Number(args[2]) : undefined;
          if (target instanceof Uint8Array) return target.slice(start, end);
          if (Array.isArray(target)) return target.slice(start, end);
          return toText(target).slice(start, end);
        }
        case "consume": {
          const n = Math.max(0, Math.floor(Number(args[1] ?? 0)));
          if (target instanceof Uint8Array) return target.slice(n);
          if (Array.isArray(target)) { target.splice(0, n); return target; }
          return toText(target).slice(n);
        }
        case "clear": {
          if (target instanceof Uint8Array) return new Uint8Array(0);
          if (Array.isArray(target)) { target.length = 0; return target; }
          return "";
        }
        case "split":
          return toText(target).split(String(args[1] ?? ""));
        case "lower":
          return toText(target).toLowerCase();
        case "upper":
          return toText(target).toUpperCase();
        case "int":
        case "i64":
          return Math.trunc(Number(target) || 0);
        case "i8":
          return ((Math.trunc(Number(target) || 0) << 24) >> 24);
        case "u8":
          return (Math.trunc(Number(target) || 0) & 0xff);
        case "i16":
          return ((Math.trunc(Number(target) || 0) << 16) >> 16);
        case "u16":
          return (Math.trunc(Number(target) || 0) & 0xffff);
        case "i32":
          return (Math.trunc(Number(target) || 0) | 0);
        case "u32":
          return (Math.trunc(Number(target) || 0) >>> 0);
        case "u64": {
          const n = Math.trunc(Number(target) || 0);
          return n < 0 ? 0 : n;
        }
        case "float":
        case "num":
        case "f32":
        case "f64": {
          const n = Number(target);
          return Number.isFinite(n) ? n : 0;
        }
        case "bool":
          return Boolean(target);
        case "type_of":
        case "type":
          if (target === null || target === undefined) return "null";
          if (typeof target === "boolean") return "bool";
          if (typeof target === "number") return "number";
          if (typeof target === "string") return "string";
          if (Array.isArray(target)) return "list";
          return "record";
        case "str":
          return toText(target);
        case "crlf": {
          const normalized = toText(target).replace(/\r?\n/g, "\r\n");
          if (args.length >= 2 && args[1] !== undefined) {
            return normalized + "\r\n\r\n" + toText(args[1]);
          }
          return normalized;
        }
        case "join":
          return Array.isArray(target) ? target.map(toText).join(String(args[1] ?? "")) : toText(target);
        case "replace":
          return toText(target).replaceAll(String(args[1] ?? ""), String(args[2] ?? ""));
        case "select": {
          const fields = args.slice(1).map(String);
          const proj = (item: any) => {
            if (!item || typeof item !== "object") return item;
            const out: Record<string, unknown> = {};
            for (const f of fields) if (f in item) out[f] = item[f];
            return out;
          };
          if (target instanceof StreamHandle) return target.collect().map(proj);
          return Array.isArray(target) ? target.map(proj) : proj(target);
        }
        case "omit": {
          const drop = new Set(args.slice(1).map(String));
          const proj = (item: any) => {
            if (!item || typeof item !== "object" || Array.isArray(item)) return item;
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(item)) if (!drop.has(k)) out[k] = v;
            return out;
          };
          if (target instanceof StreamHandle) return target.collect().map(proj);
          return Array.isArray(target) ? target.map(proj) : proj(target);
        }
        case "group_by_keys": {
          const list = target as unknown[];
          const keys = (args[1] as unknown[]) ?? [];
          const out: Record<string, unknown[]> = {};
          for (let i = 0; i < list.length; i++) {
            const k = String(keys[i]);
            if (!out[k]) out[k] = [];
            out[k].push(list[i]);
          }
          return out;
        }
        case "sum": {
          const arr = target instanceof StreamHandle ? target.collect() : Array.isArray(target) ? target : [];
          const field = args[1] !== undefined ? String(args[1]) : undefined;
          let total = 0;
          for (const it of arr) {
            total += Number(field && it && typeof it === "object" ? (it as any)[field] : it) || 0;
          }
          return total;
        }
        case "min": {
          const arr = target instanceof StreamHandle ? target.collect() : Array.isArray(target) ? target : [];
          if (arr.length === 0) return null;
          const field = args[1] !== undefined ? String(args[1]) : undefined;
          const vals = field ? arr.map((it: any) => (it && typeof it === "object" ? it[field] : it)) : arr;
          return vals.reduce((a: any, b: any) => (b < a ? b : a));
        }
        case "max": {
          const arr = target instanceof StreamHandle ? target.collect() : Array.isArray(target) ? target : [];
          if (arr.length === 0) return null;
          const field = args[1] !== undefined ? String(args[1]) : undefined;
          const vals = field ? arr.map((it: any) => (it && typeof it === "object" ? it[field] : it)) : arr;
          return vals.reduce((a: any, b: any) => (b > a ? b : a));
        }
        case "avg":
        case "mean": {
          const arr = target instanceof StreamHandle ? target.collect() : Array.isArray(target) ? target : [];
          if (arr.length === 0) return null;
          const field = args[1] !== undefined ? String(args[1]) : undefined;
          let total = 0;
          for (const it of arr) {
            const v = Number(field && it && typeof it === "object" ? (it as any)[field] : it);
            if (Number.isFinite(v)) total += v;
          }
          return total / arr.length;
        }
        case "pluck": {
          const arr = target instanceof StreamHandle ? target.collect() : Array.isArray(target) ? target : [];
          const field = args[1] !== undefined ? String(args[1]) : "";
          return arr.map((it: any) => (it && typeof it === "object" ? (it[field] ?? null) : null));
        }
        case "compact": {
          const arr = target instanceof StreamHandle ? target.collect() : Array.isArray(target) ? target : [];
          return arr.filter((it: any) => it !== null && it !== undefined);
        }
        case "flat":
        case "flatten": {
          const arr = target instanceof StreamHandle ? target.collect() : Array.isArray(target) ? target : [target];
          return arr.flat(Number(args[1] ?? 1));
        }
        case "reverse":
          if (Array.isArray(target)) return [...target].reverse();
          return toText(target).split("").reverse().join("");
        case "chunk": {
          const size = Math.max(1, Math.trunc(Number(args[1] ?? 1)));
          const arr = target instanceof StreamHandle ? target.collect() : Array.isArray(target) ? target : [];
          const out: unknown[][] = [];
          for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
          return out;
        }
        case "keys":
          return target && typeof target === "object" ? Object.keys(target as Record<string, unknown>) : [];
        case "values":
          return target && typeof target === "object" ? Object.values(target as Record<string, unknown>) : [];
        case "entries":
          return target && typeof target === "object"
            ? Object.entries(target as Record<string, unknown>).map(([key, value]) => ({ key, value }))
            : [];
        case "fail":
        case "err":
          return { ok: false, error: target === undefined ? "failed" : toText(target) };
        case "ok":
          return { ok: true, value: target };
        case "uniq":
        case "unique": {
          const arr = target instanceof StreamHandle ? target.collect() : Array.isArray(target) ? target : null;
          return arr ? Array.from(new Set(arr)) : target;
        }
        case "uniq_by_keys": {
          const list = target instanceof StreamHandle ? target.collect() : Array.isArray(target) ? target : [];
          const keys = Array.isArray(args[1]) ? (args[1] as unknown[]) : [];
          const seen = new Set<unknown>();
          const out: unknown[] = [];
          for (let i = 0; i < list.length; i++) {
            const k = keys[i];
            if (!seen.has(k)) {
              seen.add(k);
              out.push(list[i]);
            }
          }
          return out;
        }
        case "sort": {
          const arr = target instanceof StreamHandle ? target.collect() : Array.isArray(target) ? [...target] : [target];
          const desc = Boolean(args[1]);
          const cmp = (a: any, b: any): number => {
            if (a === b) return 0;
            if (Array.isArray(a) && Array.isArray(b)) {
              const n = Math.min(a.length, b.length);
              for (let i = 0; i < n; i++) {
                const c = cmp(a[i], b[i]);
                if (c !== 0) return c;
              }
              return a.length - b.length;
            }
            return a < b ? -1 : a > b ? 1 : 0;
          };
          arr.sort((a, b) => (desc ? -cmp(a, b) : cmp(a, b)));
          return arr;
        }
        case "tally_keys": {
          const keys = target as unknown[];
          const counts = new Map<string, number>();
          for (const k of keys) {
            const ks = String(k);
            counts.set(ks, (counts.get(ks) ?? 0) + 1);
          }
          return Array.from(counts.entries())
            .map(([key, n]) => ({ key, n }))
            .sort((a, b) => b.n - a.n);
        }
      }
    }

    const reflexHints: Record<string, string> = {
      "method.startsWith": "use .starts(prefix)",
      "method.endsWith": "use .ends(suffix)",
      "method.includes": "use .has(item)",
      "method.contains": "use .has(item)",
      "method.substring": "use .slice(start, end)",
      "method.substr": "use .slice(start, end)",
      "method.toLowerCase": "use .lower()",
      "method.toUpperCase": "use .upper()",
      "method.length": "use .len",
      "json.parse": "use json.decode(str)",
      "json.stringify": "use json.encode(val)",
      "data.parse": "use data.csv(str), data.ndjson(str), or json.decode(str)",
      "bytes.from": "use bytes(strOrList)",
      "bytes.fromHex": "use bytes.hex.decode(hexStr)",
      "bytes.fromBase64": "use bytes.base64.decode(b64Str)",
      "method.append": "use .extend(bytes) on bytes.builder() or [...list, item] on lists",
      "method.concat": "use .extend(bytes) on bytes.builder() or [...a, ...b] on lists",
      "method.toString": "use .str() on bytes or str(val)",
      "method.push": "use xs.push(item) or xs = [...xs, item]",
      "method.filter": "use pipe: xs |> where(.cond)",
      "method.map": "use pipe: xs |> map(fn(.))",
      "method.sort": "use pipe: xs |> sort(.key) or sort(xs)",
      "builtin.parseInt": "use int(str)",
      "builtin.parseFloat": "use float(str) or num(str)",
      "builtin.Number": "use num(val) or float(val)",
      "Object.keys": "use keys(rec)",
      "Object.values": "use values(rec)",
      "Object.entries": "use entries(rec) -> [{key, value}]",
      "pipe.filter": "use pipe: xs |> where(.cond)",
      "pipe.groupBy": "use pipe: xs |> group(.field)",
      "pipe.sortBy": "use pipe: xs |> sort(.field) or |> sort(-.field)",
      "pipe.orderBy": "use pipe: xs |> sort(.field) or |> sort(-.field)",
      "pipe.countBy": "use pipe: xs |> tally(.field)",
      "pipe.distinct": "use pipe: xs |> unique or |> unique(.field)",
      "pipe.limit": "use pipe: xs |> take(n)",
      "pipe.offset": "use pipe: xs |> drop(n) or |> skip(n)",
      "pipe.length": "use pipe: xs |> len or |> count",
      "pipe.size": "use pipe: xs |> len or |> count",
      "pipe.every": "use pipe: xs |> all(.cond)",
      "pipe.some": "use pipe: xs |> any(.cond)",
      "pipe.reduce": "use for x in xs { ... } or |> sum / min / max / avg",
      "pipe.fold": "use for x in xs { ... } or |> sum / min / max / avg",
      "pipe.forEach": "use for x in xs { ... } or |> map(...)",
      "pipe.each": "use for x in xs { ... } or |> map(...)",
      "pipe.flatMap": "use pipe: xs |> map(...) |> flat",
      "pipe.slice": "use pipe: xs |> drop(start) |> take(count) or xs.slice(start, end)",
    };
    const hint = reflexHints[`${ns}.${fn}`];
    throw new Error(`Unknown host call: ${ns}.${fn}${hint ? ` (hint: ${hint})` : ""}`);
  };

  const mod = getCompiledModule(wasmBytes).mod;
  const inst = new WebAssembly.Instance(mod, { env });
  const exports = inst.exports as unknown as WasmExports;
  wasmMemory = exports.memory;
  fuelGlobal = (inst.exports.fuel_remaining as WebAssembly.Global | undefined) ?? null;
  const heapPtrGlobal = (inst.exports.heap_ptr as WebAssembly.Global | undefined) ?? null;
  const heapBase = manifest.heapBase ?? 0;
  let stepHeapBase = heapBase;
  const pinDurableHeap = () => {
    if (heapPtrGlobal && heapBase > 0) {
      stepHeapBase = Math.max(heapBase, (((heapPtrGlobal.value as number) | 0) + 7) & ~7);
    }
  };
  const resetLmHeap = () => {
    if (heapPtrGlobal && stepHeapBase > 0) {
      let floor = stepHeapBase;
      if (durableTbufs.length > 0 && wasmMemory) {
        const { dv } = getLmView();
        for (let i = 0; i < durableTbufs.length; i++) {
          const dt = durableTbufs[i];
          const h = (dt.g.value as number) | 0;
          if ((h & LM_TAG) !== 0) {
            const p = h & LM_PTR_MASK;
            if (p >= heapBase) {
              const cap = dv.getUint32(p + 8, true);
              const dp = dv.getUint32(p + 16, true);
              const endHdr = (p + 20 + 7) & ~7;
              const endData = (dp + cap * dt.elemSize + 7) & ~7;
              if (endHdr > floor) floor = endHdr;
              if (endData > floor) floor = endData;
            }
          }
        }
      }
      stepHeapBase = floor;
      heapPtrGlobal.value = floor;
    }
  };
  syncFuelToWasm();

  const numGlobals: Array<{ name: string; g: WebAssembly.Global }> = [];
  for (const name of manifest.numericRootGlobals ?? []) {
    const g = (inst.exports as Record<string, unknown>)[`__rv_${name}`] as WebAssembly.Global | undefined;
    if (g) numGlobals.push({ name, g });
  }
  const durableTbufs: Array<{ name: string; elemKind: number; elemSize: number; g: WebAssembly.Global }> = [];
  for (const dt of manifest.durableTbufGlobals ?? []) {
    const g = (inst.exports as Record<string, unknown>)[`__dt_${dt.name}`] as WebAssembly.Global | undefined;
    if (g) durableTbufs.push({ name: dt.name, elemKind: dt.elemKind, elemSize: dt.elemSize, g });
  }
  const lmAllocFnForDur = typeof exports.__lm_alloc === "function" ? (exports.__lm_alloc as (n: number) => number) : null;
  const hydrateDurableTbuf = (dt: { name: string; elemKind: number; elemSize: number; g: WebAssembly.Global }) => {
    if (!lmAllocFnForDur) return;
    const raw = snapshot.rootVars[dt.name];
    const arr = Array.isArray(raw) ? raw : [];
    const len = arr.length;
    const cap = len > 0 ? len : 1;
    const hdr = lmAllocFnForDur(20);
    const dp = lmAllocFnForDur(cap * dt.elemSize);
    const { u8, dv } = getLmView();
    dv.setInt32(hdr, 1, true);
    dv.setInt32(hdr + 4, len, true);
    dv.setInt32(hdr + 8, cap, true);
    dv.setInt32(hdr + 12, dt.elemKind, true);
    dv.setInt32(hdr + 16, dp, true);
    for (let i = 0; i < len; i++) {
      const v = Number(arr[i] ?? 0);
      switch (dt.elemKind) {
        case 0: u8[dp + i] = v & 0xff; break;
        case 1: dv.setInt8(dp + i, v | 0); break;
        case 2: dv.setUint16(dp + i * 2, v & 0xffff, true); break;
        case 3: dv.setInt16(dp + i * 2, v | 0, true); break;
        case 4: dv.setUint32(dp + i * 4, v >>> 0, true); break;
        case 5: dv.setInt32(dp + i * 4, v | 0, true); break;
        case 6: dv.setBigUint64(dp + i * 8, BigInt(Math.trunc(v)), true); break;
        case 7: dv.setBigInt64(dp + i * 8, BigInt(Math.trunc(v)), true); break;
        case 8: dv.setFloat32(dp + i * 4, v, true); break;
        case 9: dv.setFloat64(dp + i * 8, v, true); break;
      }
    }
    dt.g.value = (hdr | LM_TAG) | 0;
  };
  const rehydrateS2Dict = (dict: Record<string, unknown>) => {
    for (const k of Object.keys(dict)) {
      const v = dict[k];
      const m = VerinMapObj.fromJSON(v);
      if (m) { dict[k] = m; continue; }
      const bs = VerinBitSetObj.fromJSON(v);
      if (bs) dict[k] = bs;
    }
  };
  const loadNumGlobals = () => {
    rehydrateS2Dict(snapshot.rootVars);
    rehydrateS2Dict(snapshot.stateVars);
    for (let i = 0; i < numGlobals.length; i++) {
      const ng = numGlobals[i];
      const v = snapshot.rootVars[ng.name];
      ng.g.value = typeof v === "number" ? v : Number(v ?? 0);
    }
    if (durableTbufs.length > 0 && heapPtrGlobal && heapBase > 0) {
      heapPtrGlobal.value = heapBase;
      for (let i = 0; i < durableTbufs.length; i++) {
        hydrateDurableTbuf(durableTbufs[i]);
      }
      pinDurableHeap();
    }
  };
  const flushNumGlobals = () => {
    for (let i = 0; i < numGlobals.length; i++) {
      const ng = numGlobals[i];
      snapshot.rootVars[ng.name] = Number(ng.g.value);
    }
    for (let i = 0; i < durableTbufs.length; i++) {
      const dt = durableTbufs[i];
      const h = (dt.g.value as number) | 0;
      if ((h & LM_TAG) !== 0) snapshot.rootVars[dt.name] = decodeLm(h & LM_PTR_MASK);
    }
  };

  const assertInvariants = () => {
    if (!hasSafetyChecks || !shouldCheckInvariants) return;
    const res = exports.check_invariants();
    if (res < 0) {
      throw new InvariantViolationError(-res - 1, snapshot.state);
    }
  };

  const refreshWaiting = () => {
    const cur = stateByName.get(snapshot.state);
    if (!cur || cur.isFinal) {
      snapshot.done = true;
      snapshot.waiting = undefined;
      return;
    }
    if (cur.timers.length > 0) flushNumGlobals();
    snapshot.waiting = {
      events: cur.events,
      timers: cur.timers.map((t, idx) => {
        let delay = t.durationMs;
        let attempt: number | undefined;
        if (t.attemptVar) {
          attempt = Math.max(1, Number(snapshot.rootVars[t.attemptVar] ?? 1));
        }
        if (t.backoffFactor !== undefined && t.backoffFactor > 0) {
          const exp = Math.max(0, (attempt ?? 1) - 1);
          delay = Math.round(delay * Math.pow(t.backoffFactor, exp));
          if (t.backoffCapMs !== undefined) delay = Math.min(delay, t.backoffCapMs);
        }
        const baseDurationMs = delay;
        if (t.jitterPercent !== undefined || t.jitterMs !== undefined) {
          const span =
            t.jitterPercent !== undefined ? delay * (t.jitterPercent / 100) : (t.jitterMs ?? 0);
          // Hash-derived jitter in [-1, +1]: deterministic under explicit seed, naturally spread across traceIds!
          const entropy = `${options.seed ?? snapshot.traceId}:${snapshot.state}:${snapshot.transitionSeq}:${attempt ?? 0}:${idx}`;
          const digest = createHash("sha256").update(entropy).digest();
          const u = (digest.readUInt32BE(0) / 0xffffffff) * 2 - 1;
          delay = Math.max(1, Math.round(delay + u * span));
        }
        return {
          id: `__timer_${cur.name}_${idx}__`,
          kind: t.kind,
          durationMs: delay,
          ...(baseDurationMs !== delay || t.backoffFactor !== undefined ? { baseDurationMs } : {}),
          durationRaw: t.durationRaw,
          ...(attempt !== undefined ? { attempt } : {}),
        };
      }),
    };
  };

  const performTransition = (
    fromState: StateManifestEntry,
    targetId: number,
    args: unknown[],
    viaEvent?: string,
  ) => {
    exports.exit_state(fromState.id);
    snapshot.stateVars = {};
    const next = stateById.get(targetId)!;
    snapshot.transitionSeq++;
    snapshot.state = next.name;
    snapshot.stateArgs = {};
    next.params.forEach((paramName, idx) => {
      if (idx < args.length) snapshot.stateArgs[paramName] = args[idx];
    });
    if (shouldJournal) {
      appendJournal(snapshot.journal, {
        kind: "transition",
        fromState: fromState.name,
        toState: next.name,
        event: viaEvent,
      });
    }

    if (next.isFinal) {
      snapshot.done = true;
      snapshot.output = args.length === 1 ? args[0] : args.length === 0 ? null : snapshot.stateArgs;
      snapshot.waiting = undefined;
      exports.enter_state(next.id);
      return;
    }

    enterAndSettle(next.name, args);
  };

  const enterAndSettle = (stateName: string, args: unknown[]) => {
    let cur = stateByName.get(stateName)!;
    snapshot.state = cur.name;
    snapshot.stateArgs = {};
    cur.params.forEach((paramName, idx) => {
      if (idx < args.length) snapshot.stateArgs[paramName] = args[idx];
    });

    for (let hop = 0; hop < 1000; hop++) {
      pendingTransition = null;
      transitionedFlag = false;
      localFrameDepth = 1;
      localFrames[0].clear();
      if (options.texts) {
        for (const [k, v] of Object.entries(options.texts)) localFrames[0].set(k, v);
      }

      exports.enter_state(cur.id);
      if (snapshot.done) return;

      if (pendingTransition) {
        const nextTrans: { targetId: number; args: unknown[] } = pendingTransition;
        pendingTransition = null;
        exports.exit_state(cur.id);
        snapshot.stateVars = {};
        const next = stateById.get(nextTrans.targetId)!;
        snapshot.transitionSeq++;
        snapshot.state = next.name;
        snapshot.stateArgs = {};
        next.params.forEach((p, idx) => {
          snapshot.stateArgs[p] = nextTrans.args[idx];
        });
        if (shouldJournal) {
          appendJournal(snapshot.journal, { kind: "transition", fromState: cur.name, toState: next.name });
        }
        if (next.isFinal) {
          snapshot.done = true;
          snapshot.output =
            nextTrans.args.length === 1
              ? nextTrans.args[0]
              : nextTrans.args.length === 0
                ? null
                : snapshot.stateArgs;
          snapshot.waiting = undefined;
          exports.enter_state(next.id);
          return;
        }
        cur = next;
        continue;
      }

      refreshWaiting();
      return;
    }
    throw new Error("Exceeded maximum synchronous transition hops (64)");
  };

  const replayPostponed = () => {
    if (snapshot.done || snapshot.postponed.length === 0) return;
    const queued = snapshot.postponed.splice(0, snapshot.postponed.length);
    for (const ev of queued) {
      if (snapshot.done) break;
      const cur = stateByName.get(snapshot.state);
      if (!cur) break;
      const evId = resolveEventId(manifest.eventIds, ev.name);
      if (evId === undefined) continue;
      currentEvent = ev;
      const handled = exports.handle_event(cur.id, evId);
      if (handled === 1) {
        const pend = pendingTransition;
        pendingTransition = null;
        if (pend) {
          performTransition(cur, pend.targetId, pend.args, ev.name);
        } else {
          refreshWaiting();
        }
        assertInvariants();
      }
    }
  };

  const resetStepBuffers = () => {
    handles.length = 1;
    resetLmHeap();
    if (emits.length > 0) emits.length = 0;
    if (ptyBuf.length > 0) ptyBuf = "";
    if (!isRawMode) {
      fuelUsed = 0;
      syncFuelToWasm();
    }
    subjectHandle = 0;
    pendingTransition = null;
    transitionedFlag = false;
    if (iterators.size > 0) iterators.clear();
    localFrameDepth = 1;
    if (localFrames[0].size > 0) localFrames[0].clear();
    if (options.texts) {
      for (const [k, v] of Object.entries(options.texts)) localFrames[0].set(k, v);
    }
  };
  const resetStepBuffersRaw = () => {
    if (handles.length > 1) handles.length = 1;
    if (heapPtrGlobal && stepHeapBase > 0) heapPtrGlobal.value = stepHeapBase;
    if (emits.length > 0) emits.length = 0;
    pendingTransition = null;
    transitionedFlag = false;
    localFrameDepth = 1;
    if (localFrames[0].size > 0) localFrames[0].clear();
  };

  // Rank 9 + Opt #2: Single-pass inline bump allocation of UTF-8 string into WASM linear memory as `LmStr` (kind=5)!
  lmAllocFn = typeof exports.__lm_alloc === "function" ? (exports.__lm_alloc as (n: number) => number) : null;
  const allocLmStr = (s: string): number => {
    if (!lmAllocFn) return alloc(s);
    const n = s.length;
    const { u8, dv } = getLmView();
    // Single-pass ASCII fast path: bump heapPtrGlobal directly in JS (zero WASM __lm_alloc call!)
    if (heapPtrGlobal) {
      const hdr = (heapPtrGlobal.value as number) | 0;
      const need = (16 + n + 7) & ~7;
      if (hdr > 0 && hdr + need <= u8.length) {
        const dp = hdr + 16;
        let ascii = true;
        for (let i = 0; i < n; i++) {
          const ch = s.charCodeAt(i);
          if (ch >= 0x80) { ascii = false; break; }
          u8[dp + i] = ch;
        }
        if (ascii) {
          heapPtrGlobal.value = hdr + need;
          dv.setInt32(hdr, 5, true);
          dv.setInt32(hdr + 4, n, true);
          dv.setInt32(hdr + 8, dp, true);
          dv.setInt32(hdr + 12, 1, true);
          return (hdr | LM_TAG) | 0;
        }
      }
    }
    const enc = textEncoder.encode(s);
    const blen = enc.length;
    const hdr = lmAllocFn(16 + blen);
    const dp = hdr + 16;
    const { u8: u8b, dv: dvb } = getLmView();
    dvb.setInt32(hdr, 5, true);
    dvb.setInt32(hdr + 4, blen, true);
    dvb.setInt32(hdr + 8, dp, true);
    dvb.setInt32(hdr + 12, 0, true);
    u8b.set(enc, dp);
    return (hdr | LM_TAG) | 0;
  };

  // Rank 6 + Opt #2: Pre-bind direct typed WASM view exports (`__v_<pSig>_<rSig>__<name>`) with zero-rest-array & monomorphic IC!
  interface FastViewEntry {
    arity: number;
    invoke: (args: unknown[]) => unknown;
    invokeDirect: (a0: unknown, a1: unknown, a2: unknown) => unknown;
  }
  const fastViewByName = new Map<string, FastViewEntry>();
  const makeArgConv = (c: string): ((v: unknown) => number) =>
    c === "f" ? (v) => Number(v) : c === "b" ? (v) => (v ? 1 : 0) : c === "s" ? (v) => (typeof v === "string" ? allocLmStr(v) : alloc(v)) : (v) => alloc(v);
  for (const [expName, expVal] of Object.entries(exports)) {
    if (!expName.startsWith("__v_") || typeof expVal !== "function") continue;
    const sep = expName.indexOf("__", 4);
    if (sep < 0) continue;
    const sigPart = expName.slice(4, sep);
    const vName = expName.slice(sep + 2);
    const us = sigPart.indexOf("_");
    if (us < 0) continue;
    const pSig = sigPart.slice(0, us);
    const rSig = sigPart.slice(us + 1);
    const fn = expVal as (...a: number[]) => number;
    const arity = pSig.length;
    const convRet: (r: number) => unknown =
      rSig === "f" ? (r) => r : rSig === "b" ? (r) => r !== 0 : deref;
    let invoke: (args: unknown[]) => unknown;
    let invokeDirect: (a0: unknown, a1: unknown, a2: unknown) => unknown;
    if (arity === 0) {
      invokeDirect = rSig === "f" ? () => fn() : () => convRet(fn());
      invoke = () => invokeDirect(undefined, undefined, undefined);
    } else if (arity === 1) {
      const f0 = makeArgConv(pSig[0]);
      invokeDirect =
        pSig[0] === "f" && rSig === "f"
          ? (a0) => fn(Number(a0))
          : rSig === "f"
            ? (a0) => fn(f0(a0))
            : (a0) => convRet(fn(f0(a0)));
      invoke = (args) => invokeDirect(args[0], undefined, undefined);
    } else if (arity === 2) {
      const f0 = makeArgConv(pSig[0]);
      const f1 = makeArgConv(pSig[1]);
      invokeDirect =
        rSig === "f"
          ? (a0, a1) => fn(f0(a0), f1(a1))
          : (a0, a1) => convRet(fn(f0(a0), f1(a1)));
      invoke = (args) => invokeDirect(args[0], args[1], undefined);
    } else if (arity === 3) {
      const f0 = makeArgConv(pSig[0]);
      const f1 = makeArgConv(pSig[1]);
      const f2 = makeArgConv(pSig[2]);
      invokeDirect =
        rSig === "f"
          ? (a0, a1, a2) => fn(f0(a0), f1(a1), f2(a2))
          : (a0, a1, a2) => convRet(fn(f0(a0), f1(a1), f2(a2)));
      invoke = (args) => invokeDirect(args[0], args[1], args[2]);
    } else {
      const convs = Array.from(pSig, makeArgConv);
      const raw = new Array<number>(arity);
      invoke = (args) => {
        for (let i = 0; i < arity; i++) raw[i] = convs[i](args[i]);
        return convRet(fn(...raw));
      };
      invokeDirect = () => undefined;
    }
    fastViewByName.set(vName, { arity, invoke, invokeDirect });
  }

  let viewCallDepth = 0;
  let lastFastViewName = "";
  let lastFastView: FastViewEntry | undefined;
  let fastFuelTick = 0;
  const resetViewOuter = () => {
    if (handles.length > 1) handles.length = 1;
    if (heapPtrGlobal && stepHeapBase > 0) heapPtrGlobal.value = stepHeapBase;
    if (isRawMode) return;
    if (!isFastMode) {
      fuelUsed = 0;
      syncFuelToWasm();
    } else if (fuelGlobal && (++fastFuelTick & 63) === 0 && (fuelGlobal.value as number) < 10_000_000) {
      fuelUsed = 0;
      fuelGlobal.value = fuelLimit > 0x7fffffff ? 0x7fffffff : fuelLimit;
    }
  };
  const getRawViewInvoker = (name: string): ((...args: unknown[]) => unknown) => {
    const fast = fastViewByName.get(name);
    if (fast) {
      const arity = fast.arity;
      const direct = fast.invokeDirect;
      if (arity === 0) {
        return () => {
          if (handles.length > 1) handles.length = 1;
          if (heapPtrGlobal && stepHeapBase > 0) heapPtrGlobal.value = stepHeapBase;
          return direct(undefined, undefined, undefined);
        };
      }
      if (arity === 1) {
        return (a0: unknown) => {
          if (handles.length > 1) handles.length = 1;
          if (heapPtrGlobal && stepHeapBase > 0) heapPtrGlobal.value = stepHeapBase;
          return direct(a0, undefined, undefined);
        };
      }
      if (arity === 2) {
        return (a0: unknown, a1: unknown) => {
          if (handles.length > 1) handles.length = 1;
          if (heapPtrGlobal && stepHeapBase > 0) heapPtrGlobal.value = stepHeapBase;
          return direct(a0, a1, undefined);
        };
      }
      if (arity === 3) {
        return (a0: unknown, a1: unknown, a2: unknown) => {
          if (handles.length > 1) handles.length = 1;
          if (heapPtrGlobal && stepHeapBase > 0) heapPtrGlobal.value = stepHeapBase;
          return direct(a0, a1, a2);
        };
      }
      return (...args: unknown[]) => {
        if (handles.length > 1) handles.length = 1;
        if (heapPtrGlobal && stepHeapBase > 0) heapPtrGlobal.value = stepHeapBase;
        return fast.invoke(args);
      };
    }
    return (...args: unknown[]) => evalViewByName(name, args);
  };
  const evalViewFast = (name: string, argc: number, a0: unknown, a1: unknown, a2: unknown): unknown => {
    let fast = name === lastFastViewName ? lastFastView : undefined;
    if (!fast) {
      fast = fastViewByName.get(name);
      if (fast) {
        lastFastViewName = name;
        lastFastView = fast;
      }
    }
    if (fast && argc === fast.arity) {
      if (viewCallDepth === 0) {
        viewCallDepth = 1;
        resetViewOuter();
        try {
          return fast.invokeDirect(a0, a1, a2);
        } finally {
          viewCallDepth = 0;
        }
      }
      viewCallDepth++;
      try {
        return fast.invokeDirect(a0, a1, a2);
      } finally {
        viewCallDepth--;
      }
    }
    const args = argc === 0 ? [] : argc === 1 ? [a0] : argc === 2 ? [a0, a1] : [a0, a1, a2];
    return evalViewByName(name, args);
  };
  const evalViewByName = (name: string, args: unknown[] = []): unknown => {
    const fast = name === lastFastViewName ? lastFastView : fastViewByName.get(name);
    if (fast && args.length === fast.arity) {
      const isOuter = viewCallDepth === 0;
      viewCallDepth++;
      if (isOuter) resetViewOuter();
      try {
        return fast.invoke(args);
      } finally {
        viewCallDepth--;
      }
    }
    const idx = viewIndexByName.get(name);
    if (idx === undefined) throw new Error(`Unknown view '${name}'`);
    if (typeof exports.eval_view !== "function") return undefined;
    const isOuter = viewCallDepth === 0;
    viewCallDepth++;
    if (isOuter) resetViewOuter();
    try {
      const argsH = args.length > 0 ? alloc(args) : 0;
      const h = exports.eval_view(idx, argsH);
      return deref(h);
    } finally {
      viewCallDepth--;
    }
  };

  const evalAllViews = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    if (zeroArgViews.length === 0 || typeof exports.eval_view !== "function") return out;
    for (let i = 0; i < zeroArgViews.length; i++) {
      const v = zeroArgViews[i];
      out[v.name] = deref(exports.eval_view(v.idx, 0));
    }
    return out;
  };

  return {
    exports,
    stateByName,
    enterAndSettle,
    performTransition,
    refreshWaiting,
    assertInvariants,
    checkEventually: () => (hasEventuallyChecks && exports.check_eventually ? exports.check_eventually() !== 0 : true),
    resetStepBuffers,
    resetStepBuffersRaw,
    replayPostponed,
    evalViewFast,
    evalViewByName,
    getRawViewInvoker,
    evalAllViews,
    loadNumGlobals,
    flushNumGlobals,
    pinDurableHeap,
    initSecretsOnly: () => {
      for (const sec of manifest.secrets ?? []) {
        anySecretCreated = true;
        const raw = options.secrets?.[sec.key] ?? process.env[sec.key] ?? "";
        secrets.set(sec.name, new SecretHandle(sec.key, raw));
      }
    },
    setCurrentEvent: (ev: StepEvent) => { currentEvent = ev; },
    setCurrentEventFast: (name: string, args?: unknown[]) => {
      currentEvent.name = name;
      currentEvent.args = args;
    },
    takeEmits: () => (emits.length > 0 ? emits.slice() : []),
    takePendingTransition: () => {
      const p = pendingTransition;
      pendingTransition = null;
      return p;
    },
    consumePendingTransition: () => {
      const p = pendingTransition;
      pendingTransition = null;
      return p;
    },
    getFuelUsed: () => {
      syncFuelFromWasm();
      return fuelUsed;
    },
    invokeParThunk: (thunkName: string, env: Record<string, unknown>, item: unknown): { value: unknown; ptyOutput: string } => {
      loadNumGlobals();
      const fnExport = exports[thunkName] as ((envH: number, itemH: number) => number) | undefined;
      if (typeof fnExport !== "function") {
        throw new Error(`Missing WASM parallel thunk '${thunkName}'`);
      }
      const frame = new Map<string, unknown>();
      for (const [k, v] of Object.entries(env)) frame.set(k, v);
      localFrames[localFrameDepth] = frame;
      localFrameDepth++;
      try {
        const itemH = item !== null && item !== undefined ? alloc(item) : 0;
        const resH = fnExport(0, itemH);
        return { value: deref(resH), ptyOutput: ptyBuf };
      } finally {
        localFrameDepth--;
      }
    },
    toStepResult: (ok: boolean, refused?: StepResult["refused"], lazyViews = false): StepResult => {
      syncFuelFromWasm();
      const res: StepResult = {
        ok,
        refused,
        snapshot,
        done: snapshot.done,
        eventuallySatisfied: hasEventuallyChecks && exports.check_eventually ? exports.check_eventually() !== 0 : true,
        output: snapshot.output,
        emits: emits.length > 0 ? emits.slice() : [],
        ptyOutput: ptyBuf,
        fuelUsed,
      };
      if (zeroArgViews.length > 0) {
        if (lazyViews) {
          Object.defineProperty(res, "views", {
            enumerable: true,
            configurable: true,
            get() {
              return evalAllViews();
            },
          });
        } else {
          res.views = evalAllViews();
        }
      }
      return res;
    },
  };
}

export function runWasmThunk(
  wasmBytes: Uint8Array,
  savedSnapshot: Snapshot,
  thunkName: string,
  env: Record<string, unknown>,
  item: unknown,
  options: HostOptions = {},
): { value: unknown; ptyOutput: string } {
  const cached = getCompiledModule(wasmBytes);
  const snapshot: Snapshot = JSON.parse(JSON.stringify(savedSnapshot)) as Snapshot;
  if (!Array.isArray(snapshot.postponed)) snapshot.postponed = [];
  if (!snapshot.pinnedFlags) snapshot.pinnedFlags = {};
  const rt = createRuntime(wasmBytes, cached.manifest, snapshot, options);
  return rt.invokeParThunk(thunkName, env, item);
}
