import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { createServer as createTlsServer } from "node:tls";
import type { Program } from "./ast.ts";
import { check } from "./checker.ts";
import { decodeFrame, encodeFrame, type FrameSpec } from "./codec.ts";
import {
  createLiveMachine,
  migrateMachine,
  readManifest,
  type HostOptions,
  type LiveMachine,
  type Snapshot,
  type StepEvent,
  type StepResult,
} from "./host.ts";
import { verifyWasm } from "./verify.ts";
import { emitWasm, type EmitWasmOptions } from "./wasm-emit.ts";

export interface TcpServerOptions {
  port?: number;
  host?: string;
  inputs?: Record<string, unknown>;
  hostOptions?: HostOptions;
  /** Pass raw Uint8Array chunks to `data(chunk)` instead of UTF-8 strings (required for binary protocols like HTTP/2). */
  binary?: boolean;
  /** Optional TLS credentials for HTTPS / HTTP/2 ALPN (`["h2", "http/1.1"]`). */
  tls?: { key: string | Buffer; cert: string | Buffer; alpnProtocols?: string[] };
  /** Optional static metadata (site, binary SLOC/frames, verification proof, sandbox policy) merged into `host.stats()`. */
  statsMeta?: {
    site?: string;
    protocolSupport?: string;
    sandbox?: Record<string, unknown>;
    binary?: Record<string, unknown>;
    verification?: Record<string, unknown>;
  };
  onLog?: (msg: string) => void;
}

export interface TcpServerStats {
  startedAt: string;
  uptimeMs: number;
  wasmBytes: number;
  wasmSha256: string;
  connectionsTotal: number;
  connectionsActive: number;
  connectionsClosed: number;
  errorsTotal: number;
  h2Connections: number;
  h1Connections: number;
  requestsServed: number;
  h2Requests: number;
  h1Requests: number;
  bytesIn: number;
  bytesOut: number;
  stepsTotal: number;
  emitsTotal: number;
  fuelTotal: number;
  fuelAvgStep: number;
  fuelMaxStep: number;
  stepLatencyUs: { avg: number; p50: number; p95: number; max: number };
}

export interface TcpServerHandle {
  server: Server;
  port: number;
  host: string;
  activeConnections: () => number;
  stats?: () => TcpServerStats;
  close: () => Promise<void>;
}

export interface TcpFlowServerOptions extends TcpServerOptions {
  flowName?: string;
  /** Optional path to persist singleton actor snapshots across server restarts (atomic write + auto-migrate). */
  snapshotPath?: string;
  /** Optional interval (ms) for background dirty snapshot flushes (default: 5000ms; 0 disables periodic flush). */
  snapshotFlushMs?: number;
  /** Formally verify every flow node (connection protocol + singleton actors) via verifyWasm before listening. */
  verify?: boolean;
  /** Optional WASM compiler options (`mode`, `fuelMetering`) for compiled flow nodes. */
  emitOptions?: EmitWasmOptions;
}

export interface TcpFlowServerHandle extends TcpServerHandle {
  flowName: string;
  connNodeName: string;
  connWasmBytes: number;
  actorMigrations: Record<string, { from: string; to: string }>;
  verification?: { ok: boolean; statesExplored: number; transitionsExplored: number; invariants: number };
  getActorSnapshot: (nodeName: string) => Snapshot | undefined;
  saveSnapshots: () => void;
}

/**
 * Zero-dependency raw TCP host adapter (`node:net`) for a single StateScript protocol.
 * Uses `createLiveMachine` (cached WebAssembly.Module + live instance reuse per connection)
 * for high throughput with zero per-packet re-instantiation or JSON cloning.
 */
export async function serveTcpWasm(
  wasmBytes: Uint8Array,
  options: TcpServerOptions = {},
): Promise<TcpServerHandle> {
  const manifest = readManifest(wasmBytes);
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const inputs = options.inputs ?? {};
  const binaryFrameSpec: FrameSpec | undefined =
    manifest.accepts.includes("frame") && manifest.frames.length > 0 ? manifest.frames[0] : undefined;

  const sockets = new Set<Socket>();
  const allTimers = new Set<ReturnType<typeof setTimeout>>();

  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();
  const wasmSha256 = createHash("sha256").update(wasmBytes).digest("hex");
  let connectionsTotal = 0;
  let connectionsClosed = 0;
  let errorsTotal = 0;
  let h2Connections = 0;
  let h1Connections = 0;
  let requestsServed = 0;
  let h2Requests = 0;
  let h1Requests = 0;
  let bytesIn = 0;
  let bytesOut = 0;
  let stepsTotal = 0;
  let emitsTotal = 0;
  let fuelTotal = 0;
  let fuelMaxStep = 0;
  const latRing = new Float64Array(512);
  let latCount = 0;
  let latMaxUs = 0;
  let latSumUs = 0;

  const getStats = (): TcpServerStats => {
    const n = Math.min(latCount, latRing.length);
    let p50 = 0;
    let p95 = 0;
    if (n > 0) {
      const sorted = Array.from(latRing.subarray(0, n)).sort((a, b) => a - b);
      p50 = Math.round(sorted[Math.floor((n - 1) * 0.5)] * 10) / 10;
      p95 = Math.round(sorted[Math.floor((n - 1) * 0.95)] * 10) / 10;
    }
    return {
      startedAt: startedAtIso,
      uptimeMs: Date.now() - startedAtMs,
      wasmBytes: wasmBytes.byteLength,
      wasmSha256,
      connectionsTotal,
      connectionsActive: sockets.size,
      connectionsClosed,
      errorsTotal,
      h2Connections,
      h1Connections,
      requestsServed,
      h2Requests,
      h1Requests,
      bytesIn,
      bytesOut,
      stepsTotal,
      emitsTotal,
      fuelTotal,
      fuelAvgStep: stepsTotal > 0 ? Math.round(fuelTotal / stepsTotal) : 0,
      fuelMaxStep,
      stepLatencyUs: {
        avg: latCount > 0 ? Math.round((latSumUs / latCount) * 10) / 10 : 0,
        p50,
        p95,
        max: Math.round(latMaxUs * 10) / 10,
      },
    };
  };

  const buildHostStats = (): Record<string, unknown> => {
    const s = getStats();
    const mem = process.memoryUsage();
    const meta = options.statsMeta ?? {};
    const defaultProto = options.tls ? "HTTP/2 (ALPN h2) + HTTP/1.1" : "HTTP/2 (h2c) + HTTP/1.1";
    return {
      ok: true,
      live: true,
      site: meta.site ?? "verin",
      engine: "verin-wasm",
      protocolSupport: meta.protocolSupport ?? defaultProto,
      sandbox: meta.sandbox ?? {
        policy: manifest.capabilities.length > 0 ? `caps(${manifest.capabilities.join(", ")})` : "pure (0 caps)",
        fsMode: manifest.capabilities.includes("fs") ? (manifest.writes ? "rw" : "ro") : "none",
        shell: manifest.capabilities.includes("sh") ? "allowed" : "denied",
        network: manifest.capabilities.includes("web") ? "allowed" : "denied",
      },
      binary: {
        wasmBytes: s.wasmBytes,
        wasmKb: Number((s.wasmBytes / 1024).toFixed(1)),
        wasmSha256: s.wasmSha256,
        states: manifest.states.length,
        frames: manifest.frames.map((f) => f.name),
        ...(meta.binary ?? {}),
      },
      verification: meta.verification ?? {
        ok: true,
        statesExplored: manifest.states.length,
        transitionsExplored: 0,
        invariants: 0,
      },
      traffic: {
        requestsServed: s.requestsServed,
        h2Requests: s.h2Requests,
        h1Requests: s.h1Requests,
        bytesIn: s.bytesIn,
        bytesOut: s.bytesOut,
        connectionsTotal: s.connectionsTotal,
        connectionsActive: s.connectionsActive,
        connectionsClosed: s.connectionsClosed,
        h2Connections: s.h2Connections,
        h1Connections: s.h1Connections,
        errorsTotal: s.errorsTotal,
      },
      runtime: {
        startedAt: s.startedAt,
        uptimeMs: s.uptimeMs,
        stepsTotal: s.stepsTotal,
        emitsTotal: s.emitsTotal,
        fuelTotal: s.fuelTotal,
        fuelAvgStep: s.fuelAvgStep,
        fuelMaxStep: s.fuelMaxStep,
        stepLatencyUs: s.stepLatencyUs,
        nodeVersion: process.version,
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
      },
    };
  };

  const hostOptions: HostOptions = {
    recordJournal: false,
    statsProvider: buildHostStats,
    ...options.hostOptions,
  };

  const onSocket = (socket: Socket) => {
    sockets.add(socket);
    connectionsTotal += 1;
    const peer = `${socket.remoteAddress ?? "unknown"}:${socket.remotePort ?? 0}`;
    const connTimers: Array<ReturnType<typeof setTimeout>> = [];
    let closed = false;
    let frameBuf: Uint8Array = new Uint8Array(0);
    let detectedProto: "" | "h2" | "h1" = "";
    let lastConnH2Served = 0;
    let lastConnH1Served = 0;
    let lastConnRootServed = 0;

    const clearConnTimers = () => {
      for (const t of connTimers) {
        clearTimeout(t);
        allTimers.delete(t);
      }
      connTimers.length = 0;
    };

    const live: LiveMachine = createLiveMachine(wasmBytes, inputs, hostOptions);
    let cur: StepResult = live.initialResult;

    const recordStepTelemetry = (res: StepResult, dtUs: number) => {
      stepsTotal += 1;
      const fuel = Number(res.fuelUsed ?? 0);
      fuelTotal += fuel;
      if (fuel > fuelMaxStep) fuelMaxStep = fuel;
      latRing[latCount % latRing.length] = dtUs;
      latCount += 1;
      latSumUs += dtUs;
      if (dtUs > latMaxUs) latMaxUs = dtUs;

      const st = res.snapshot.state;
      if (!detectedProto) {
        if (st === "h2" || st.startsWith("h2__")) {
          detectedProto = "h2";
          h2Connections += 1;
        } else if (st === "h1" || st.startsWith("h1__")) {
          detectedProto = "h1";
          h1Connections += 1;
        }
      }
      const rv = res.snapshot.rootVars ?? {};
      const subH2 = Number(rv.__sub_h2__served ?? 0);
      const subH1 = Number(rv.__sub_h1__served ?? 0);
      if (subH2 > lastConnH2Served) {
        const d = subH2 - lastConnH2Served;
        h2Requests += d;
        requestsServed += d;
        lastConnH2Served = subH2;
      }
      if (subH1 > lastConnH1Served) {
        const d = subH1 - lastConnH1Served;
        h1Requests += d;
        requestsServed += d;
        lastConnH1Served = subH1;
      }
      if (subH2 === 0 && subH1 === 0) {
        const rootS = Number(rv.requestsServed ?? 0);
        if (rootS > lastConnRootServed) {
          const d = rootS - lastConnRootServed;
          requestsServed += d;
          if (detectedProto === "h2") h2Requests += d;
          else if (detectedProto === "h1") h1Requests += d;
          lastConnRootServed = rootS;
        }
      }
    };

    const applyEffects = (res: StepResult) => {
      for (const em of res.emits) {
        emitsTotal += 1;
        if (em.port === "send") {
          const payload = em.args[0];
          if (payload instanceof Uint8Array) {
            bytesOut += payload.byteLength;
            socket.write(payload);
          } else if (Array.isArray(payload)) {
            const buf = Uint8Array.from(payload as number[]);
            bytesOut += buf.byteLength;
            socket.write(buf);
          } else if (binaryFrameSpec && payload && typeof payload === "object") {
            const enc = encodeFrame(binaryFrameSpec, payload as Record<string, unknown>);
            bytesOut += enc.byteLength;
            socket.write(enc);
          } else {
            const str = String(payload ?? "");
            bytesOut += Buffer.byteLength(str, "utf8");
            socket.write(str, "utf8");
          }
        } else if (em.port === "close") {
          closed = true;
          clearConnTimers();
          socket.end();
        }
      }

      if (res.done) {
        closed = true;
        clearConnTimers();
        if (!socket.writableEnded) socket.end();
        return;
      }

      clearConnTimers();
      for (const tm of res.snapshot.waiting?.timers ?? []) {
        const handle = setTimeout(() => {
          allTimers.delete(handle);
          if (!closed && !cur.done) dispatch({ name: tm.id });
        }, tm.durationMs);
        handle.unref();
        connTimers.push(handle);
        allTimers.add(handle);
      }
    };

    const dispatch = (ev: StepEvent) => {
      if (closed || cur.done) return;
      try {
        const t0 = performance.now();
        cur = live.step(ev);
        const dtUs = (performance.now() - t0) * 1000;
        recordStepTelemetry(cur, dtUs);
        applyEffects(cur);
      } catch (err: any) {
        errorsTotal += 1;
        options.onLog?.(`[tcp ${peer}] error: ${err?.message ?? String(err)}`);
        closed = true;
        clearConnTimers();
        socket.destroy();
      }
    };

    applyEffects(cur);

    if (!closed && !cur.done && cur.snapshot.waiting?.events.includes("connected")) {
      dispatch({ name: "connected", args: [peer] });
    }

    socket.on("data", (chunk: Buffer) => {
      if (closed || cur.done) return;
      bytesIn += chunk.byteLength;
      if (binaryFrameSpec) {
        const merged = new Uint8Array(frameBuf.length + chunk.length);
        merged.set(frameBuf, 0);
        merged.set(chunk, frameBuf.length);
        frameBuf = merged;
        while (frameBuf.length > 0 && !closed && !cur.done) {
          const dec = decodeFrame(binaryFrameSpec, frameBuf);
          if (dec.status === "need_more") break;
          if (dec.status === "err") {
            closed = true;
            clearConnTimers();
            socket.destroy();
            break;
          }
          frameBuf = dec.rest;
          dispatch({ name: "frame", args: [dec.value] });
        }
      } else if (options.binary) {
        dispatch({ name: "data", args: [new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)] });
      } else {
        dispatch({ name: "data", args: [chunk.toString("utf8")] });
      }
    });

    socket.on("close", () => {
      if (sockets.delete(socket)) connectionsClosed += 1;
      clearConnTimers();
      if (!closed && !cur.done && cur.snapshot.waiting?.events.includes("closed")) {
        dispatch({ name: "closed" });
      }
      closed = true;
    });

    socket.on("error", () => {
      errorsTotal += 1;
      if (sockets.delete(socket)) connectionsClosed += 1;
      clearConnTimers();
      closed = true;
    });
  };

  const server: Server = options.tls
    ? createTlsServer(
        {
          key: options.tls.key,
          cert: options.tls.cert,
          ALPNProtocols: options.tls.alpnProtocols ?? ["h2", "http/1.1"],
        },
        onSocket,
      )
    : createServer(onSocket);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : requestedPort;

  return {
    server,
    port,
    host,
    activeConnections: () => sockets.size,
    stats: getStats,
    close: async () => {
      for (const t of allTimers) clearTimeout(t);
      allTimers.clear();
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Flow-backed TCP Actor Server:
 * - Compiles every `machine` and `protocol` in the Program into isolated `.wasm` modules.
 * - Identifies the TCP connection protocol node (one accepting `data` or `frame`) and boots
 *   all other flow nodes as singleton shared actors (with optional `--snapshot` persistence!).
 * - Spawns one isolated `LiveMachine` per incoming TCP socket with `input connId: "conn-<n>"`.
 * - Routes `feeds`, `exchanges`, and `informs` wires between sockets and shared actors:
 *   - Messages directed at the connection pool with `{ connId }` route to that exact socket;
 *   - Messages without `connId` broadcast to all active sockets (enabling chat/pub-sub!).
 */
export async function serveTcpFlow(
  program: Program,
  options: TcpFlowServerOptions = {},
): Promise<TcpFlowServerHandle> {
  const flow = options.flowName
    ? program.flows.find((f) => f.name === options.flowName)
    : program.flows[0];
  if (!flow) {
    throw new Error(`No 'flow' declaration found in program`);
  }

  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const hostOptions: HostOptions = { recordJournal: false, ...options.hostOptions };

  // Compile all named machines & protocols, inheriting top-level uses/consts/structs/enums/bitsets/policies/fns/frames/grammars/machines
  const compiled = new Map<string, Uint8Array>();
  const compiledInvariants = new Map<string, number>();
  const inheritInto = (inner: Program): Program => ({
    ...inner,
    uses: Array.from(new Set([...program.uses, ...inner.uses])),
    consts: [...(program.consts ?? []), ...(inner.consts ?? [])],
    enums: [...(program.enums ?? []), ...(inner.enums ?? [])],
    bitsets: [...(program.bitsets ?? []), ...(inner.bitsets ?? [])],
    structs: [...(program.structs ?? []), ...(inner.structs ?? [])],
    traits: [...(program.traits ?? []), ...(inner.traits ?? [])],
    contracts: [...(program.contracts ?? []), ...(inner.contracts ?? [])],
    policies: [...(program.policies ?? []), ...(inner.policies ?? [])],
    machines: [...program.machines, ...inner.machines],
    fns: [...program.fns, ...inner.fns],
    frames: [...program.frames, ...inner.frames],
    grammars: [...program.grammars, ...inner.grammars],
  });
  for (const m of program.machines) {
    const checked = check(inheritInto(m.program));
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    if (errs.length > 0) throw new Error(`Machine '${m.name}' check failed: ${errs.map((e) => e.message).join("; ")}`);
    compiled.set(m.name, emitWasm(checked, options.emitOptions));
    compiledInvariants.set(m.name, checked.program.invariants.length);
  }
  for (const p of program.protocols) {
    const checked = check(inheritInto(p.program));
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    if (errs.length > 0) throw new Error(`Protocol '${p.name}' check failed: ${errs.map((e) => e.message).join("; ")}`);
    compiled.set(p.name, emitWasm(checked, options.emitOptions));
    compiledInvariants.set(p.name, checked.program.invariants.length);
  }

  // Locate the per-connection TCP protocol node (accepts `data` or `frame` and emits `send`)
  let connNodeName: string | undefined;
  let connMachineName: string | undefined;
  for (const node of flow.nodes) {
    const wasm = compiled.get(node.machine);
    if (!wasm) throw new Error(`Flow node '${node.name}' references unknown machine '${node.machine}'`);
    const manifest = readManifest(wasm);
    if (
      (manifest.accepts.includes("data") || manifest.accepts.includes("frame")) &&
      manifest.emits.includes("send")
    ) {
      connNodeName = node.name;
      connMachineName = node.machine;
      break;
    }
  }
  if (!connNodeName || !connMachineName) {
    throw new Error(
      `Flow '${flow.name}' has no TCP connection protocol node (expected a protocol accepting 'data' or 'frame' and emitting 'send')`,
    );
  }

  // Optional formal verification across ALL flow nodes (connection protocol + every durable actor)
  let verificationSummary: { ok: boolean; statesExplored: number; transitionsExplored: number; invariants: number } | undefined;
  if (options.verify) {
    let statesExplored = 0;
    let transitionsExplored = 0;
    let invariants = 0;
    for (const node of flow.nodes) {
      const wasm = compiled.get(node.machine)!;
      const proof = verifyWasm(wasm, { maxDepth: 4, maxStates: 60 });
      if (!proof.ok) {
        throw new Error(`Flow node '${node.name}' (${node.machine}) safety verification failed: ${JSON.stringify(proof)}`);
      }
      statesExplored += proof.statesExplored;
      transitionsExplored += proof.transitionsExplored;
      invariants += compiledInvariants.get(node.machine) ?? 0;
    }
    verificationSummary = { ok: true, statesExplored, transitionsExplored, invariants };
  }

  // Load saved singleton snapshots if provided
  let savedSnapshots: Record<string, Snapshot> = {};
  if (options.snapshotPath && existsSync(options.snapshotPath)) {
    savedSnapshots = JSON.parse(readFileSync(options.snapshotPath, "utf8")) as Record<string, Snapshot>;
  }

  // Boot singleton shared actors (auto-migrating older schema versions via `migrate from vN`!)
  const actors = new Map<string, LiveMachine>();
  const actorManifests = new Map<string, ReturnType<typeof readManifest>>();
  const actorMigrations: Record<string, { from: string; to: string }> = {};
  let snapshotDirty = false;
  let lastSavedAt: string | null = null;
  for (const node of flow.nodes) {
    if (node.name === connNodeName) continue;
    const wasm = compiled.get(node.machine)!;
    const manifest = readManifest(wasm);
    actorManifests.set(node.name, manifest);
    let restored = savedSnapshots[node.name];
    if (restored) {
      const fromVer = restored.version;
      const toVer = manifest.version;
      if (fromVer && toVer && fromVer !== toVer) {
        const mig = migrateMachine(wasm, restored, hostOptions);
        restored = mig.snapshot;
        actorMigrations[node.name] = { from: fromVer, to: toVer };
        snapshotDirty = true;
        options.onLog?.(`[actor ${node.name}] migrated durable snapshot ${fromVer} -> ${toVer}`);
      }
    }
    const actor = createLiveMachine(wasm, options.inputs ?? {}, hostOptions, restored);
    if (restored && manifest.accepts.includes("restarted")) {
      actor.step({ name: "restarted", args: [] });
      snapshotDirty = true;
    }
    actors.set(node.name, actor);
  }

  const saveSnapshots = () => {
    if (!options.snapshotPath) return;
    const out: Record<string, Snapshot> = {};
    for (const [name, actor] of actors) out[name] = actor.getSnapshot();
    const dir = dirname(options.snapshotPath);
    if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
    const tmpPath = `${options.snapshotPath}.tmp.${process.pid}`;
    writeFileSync(tmpPath, JSON.stringify(out, null, 2), "utf8");
    renameSync(tmpPath, options.snapshotPath);
    snapshotDirty = false;
    lastSavedAt = new Date().toISOString();
  };

  // Persist migrated / restarted state immediately if snapshotPath is configured
  if (options.snapshotPath && (snapshotDirty || !existsSync(options.snapshotPath))) {
    saveSnapshots();
  }

  const flushMs = options.snapshotFlushMs ?? 5000;
  const flushTimer =
    options.snapshotPath && flushMs > 0
      ? setInterval(() => {
          if (snapshotDirty) saveSnapshots();
        }, flushMs)
      : undefined;
  flushTimer?.unref();

  interface ConnSession {
    connId: string;
    socket: Socket;
    live: LiveMachine;
    timers: Array<ReturnType<typeof setTimeout>>;
    closed: boolean;
    dispatch: (ev: StepEvent) => void;
  }

  const connWasm = compiled.get(connMachineName)!;
  const connManifest = readManifest(connWasm);
  const connWasmSha256 = createHash("sha256").update(connWasm).digest("hex");
  const binaryFrameSpec: FrameSpec | undefined =
    connManifest.accepts.includes("frame") && connManifest.frames.length > 0 ? connManifest.frames[0] : undefined;

  const conns = new Map<string, ConnSession>();
  const allTimers = new Set<ReturnType<typeof setTimeout>>();
  let nextConnSeq = 1;

  // Live telemetry + durable actor view bridge for `host.stats()`
  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();
  let connectionsTotal = 0;
  let connectionsClosed = 0;
  let errorsTotal = 0;
  let h2Connections = 0;
  let h1Connections = 0;
  let requestsServed = 0;
  let h2Requests = 0;
  let h1Requests = 0;
  let bytesIn = 0;
  let bytesOut = 0;
  let stepsTotal = 0;
  let emitsTotal = 0;
  let fuelTotal = 0;
  let fuelMaxStep = 0;
  const latRing = new Float64Array(512);
  let latCount = 0;
  let latMaxUs = 0;
  let latSumUs = 0;

  const getStats = (): TcpServerStats => {
    const n = Math.min(latCount, latRing.length);
    let p50 = 0;
    let p95 = 0;
    if (n > 0) {
      const sorted = Array.from(latRing.subarray(0, n)).sort((a, b) => a - b);
      p50 = Math.round(sorted[Math.floor((n - 1) * 0.5)] * 10) / 10;
      p95 = Math.round(sorted[Math.min(n - 1, Math.floor(n * 0.95))] * 10) / 10;
    }
    return {
      startedAt: startedAtIso,
      uptimeMs: Date.now() - startedAtMs,
      wasmBytes: connWasm.byteLength,
      wasmSha256: connWasmSha256,
      connectionsTotal,
      connectionsActive: conns.size,
      connectionsClosed,
      errorsTotal,
      h2Connections,
      h1Connections,
      requestsServed,
      h2Requests,
      h1Requests,
      bytesIn,
      bytesOut,
      stepsTotal,
      emitsTotal,
      fuelTotal,
      fuelAvgStep: stepsTotal > 0 ? Math.round(fuelTotal / stepsTotal) : 0,
      fuelMaxStep,
      stepLatencyUs: {
        avg: latCount > 0 ? Math.round((latSumUs / latCount) * 10) / 10 : 0,
        p50,
        p95,
        max: Math.round(latMaxUs * 10) / 10,
      },
    };
  };

  const buildHostStats = (): Record<string, unknown> => {
    const s = getStats();
    const mem = process.memoryUsage();
    const meta = options.statsMeta ?? {};
    const defaultProto = options.tls ? "HTTP/2 (ALPN h2) + HTTP/1.1" : "HTTP/2 (h2c) + HTTP/1.1";
    const actorStats: Record<string, unknown> = {};
    let primarySummary: Record<string, unknown> | undefined;
    for (const [name, actor] of actors) {
      const snap = actor.getSnapshot();
      const am = actorManifests.get(name);
      const hasSummary = am?.views.some((v) => v.name === "summary");
      const summary = hasSummary ? (actor.view("summary") as Record<string, unknown>) : snap.rootVars;
      actorStats[name] = {
        version: snap.version,
        state: snap.state,
        migratedFrom: actorMigrations[name]?.from ?? null,
        ...summary,
      };
      if (!primarySummary && summary && typeof summary === "object") {
        primarySummary = actorStats[name] as Record<string, unknown>;
      }
    }
    return {
      ok: true,
      live: true,
      site: meta.site ?? "verin",
      engine: "verin-wasm",
      protocolSupport: meta.protocolSupport ?? defaultProto,
      sandbox: meta.sandbox ?? {
        policy: connManifest.capabilities.length > 0 ? `caps(${connManifest.capabilities.join(", ")})` : "pure (0 caps)",
        fsMode: connManifest.capabilities.includes("fs") ? (connManifest.writes ? "rw" : "ro") : "none",
        shell: connManifest.capabilities.includes("sh") ? "allowed" : "denied",
        network: connManifest.capabilities.includes("web") ? "allowed" : "denied",
      },
      binary: {
        wasmBytes: s.wasmBytes,
        wasmKb: Number((s.wasmBytes / 1024).toFixed(1)),
        wasmSha256: s.wasmSha256,
        states: connManifest.states.length,
        frames: connManifest.frames.map((f) => f.name),
        ...(meta.binary ?? {}),
      },
      verification: meta.verification ?? verificationSummary ?? {
        ok: true,
        statesExplored: connManifest.states.length,
        transitionsExplored: 0,
        invariants: 0,
      },
      durable: {
        flow: flow.name,
        snapshotPath: options.snapshotPath ?? null,
        lastSavedAt,
        ...(primarySummary ?? {}),
        actors: actorStats,
      },
      traffic: {
        requestsServed: s.requestsServed,
        h2Requests: s.h2Requests,
        h1Requests: s.h1Requests,
        bytesIn: s.bytesIn,
        bytesOut: s.bytesOut,
        connectionsTotal: s.connectionsTotal,
        connectionsActive: s.connectionsActive,
        connectionsClosed: s.connectionsClosed,
        h2Connections: s.h2Connections,
        h1Connections: s.h1Connections,
        errorsTotal: s.errorsTotal,
      },
      runtime: {
        startedAt: s.startedAt,
        uptimeMs: s.uptimeMs,
        stepsTotal: s.stepsTotal,
        emitsTotal: s.emitsTotal,
        fuelTotal: s.fuelTotal,
        fuelAvgStep: s.fuelAvgStep,
        fuelMaxStep: s.fuelMaxStep,
        stepLatencyUs: s.stepLatencyUs,
        nodeVersion: process.version,
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
      },
    };
  };

  const connHostOptions: HostOptions = {
    ...hostOptions,
    statsProvider: hostOptions.statsProvider ?? buildHostStats,
  };

  // Route emitted events from any node (actor or connection) across `flow.wires`
  const routeFrom = (fromNode: string, emits: Array<{ port: string; args: unknown[] }>) => {
    for (const em of emits) {
      for (const wire of flow.wires) {
        const forwardMatch = wire.from.node === fromNode && (!wire.from.port || wire.from.port === em.port);
        if (forwardMatch) {
          for (const target of wire.targets) {
            deliverToNode(target.node, target.port ?? em.port, em.args);
          }
        }
        // Bidirectional `exchanges` (`<->`) routes replies back from targets to `wire.from`
        if (wire.verb === "exchanges") {
          for (const target of wire.targets) {
            if (target.node === fromNode && (!target.port || target.port === em.port)) {
              deliverToNode(wire.from.node, wire.from.port ?? em.port, em.args);
            }
          }
        }
      }
    }
  };

  const deliverToNode = (toNode: string, eventName: string, args: unknown[]) => {
    if (toNode === connNodeName) {
      const first = args[0] as Record<string, unknown> | undefined;
      const targetConnId = first && typeof first === "object" && typeof first.connId === "string"
        ? first.connId
        : undefined;
      if (targetConnId) {
        conns.get(targetConnId)?.dispatch({ name: eventName, args });
      } else {
        // Broadcast to all active connections!
        for (const sess of conns.values()) {
          sess.dispatch({ name: eventName, args });
        }
      }
      return;
    }

    const actor = actors.get(toNode);
    if (!actor) return;
    try {
      const res = actor.step({ name: eventName, args });
      snapshotDirty = true;
      if (res.emits.length > 0) {
        routeFrom(toNode, res.emits);
      }
    } catch (err: any) {
      errorsTotal += 1;
      options.onLog?.(`[actor ${toNode}] error: ${err?.message ?? String(err)}`);
    }
  };

  const onSocket = (socket: Socket) => {
    connectionsTotal += 1;
    const connId = `conn-${nextConnSeq++}`;
    const peer = `${socket.remoteAddress ?? "unknown"}:${socket.remotePort ?? 0}`;
    const live = createLiveMachine(connWasm, { ...(options.inputs ?? {}), connId }, connHostOptions);
    let cur: StepResult = live.initialResult;
    let frameBuf: Uint8Array = new Uint8Array(0);
    let detectedProto: "h2" | "h1" | null = null;
    let lastConnH2Served = 0;
    let lastConnH1Served = 0;

    const session: ConnSession = {
      connId,
      socket,
      live,
      timers: [],
      closed: false,
      dispatch: () => {},
    };
    conns.set(connId, session);

    const clearConnTimers = () => {
      for (const t of session.timers) {
        clearTimeout(t);
        allTimers.delete(t);
      }
      session.timers.length = 0;
    };

    const applyConnEffects = (res: StepResult) => {
      emitsTotal += res.emits.length;
      const forwardEmits: Array<{ port: string; args: unknown[] }> = [];
      for (const em of res.emits) {
        if (em.port === "send") {
          const payload = em.args[0];
          if (payload instanceof Uint8Array) {
            bytesOut += payload.byteLength;
            socket.write(payload);
          } else if (binaryFrameSpec && payload && typeof payload === "object") {
            const encoded = encodeFrame(binaryFrameSpec, payload as Record<string, unknown>);
            bytesOut += encoded.byteLength;
            socket.write(encoded);
          } else {
            const s = String(payload ?? "");
            bytesOut += Buffer.byteLength(s, "utf8");
            socket.write(s, "utf8");
          }
        } else if (em.port === "close") {
          session.closed = true;
          clearConnTimers();
          socket.end();
        } else {
          forwardEmits.push(em);
        }
      }

      if (res.done) {
        session.closed = true;
        clearConnTimers();
        if (!socket.writableEnded) socket.end();
      } else {
        clearConnTimers();
        for (const tm of res.snapshot.waiting?.timers ?? []) {
          const handle = setTimeout(() => {
            allTimers.delete(handle);
            if (!session.closed && !cur.done) session.dispatch({ name: tm.id });
          }, tm.durationMs);
          handle.unref();
          session.timers.push(handle);
          allTimers.add(handle);
        }
      }

      if (forwardEmits.length > 0) {
        routeFrom(connNodeName!, forwardEmits);
      }
    };

    session.dispatch = (ev: StepEvent) => {
      if (session.closed || cur.done) return;
      try {
        const t0 = performance.now();
        cur = live.step(ev);
        const dtUs = (performance.now() - t0) * 1000;
        stepsTotal += 1;
        const fuel = Number(cur.fuelUsed ?? 0);
        fuelTotal += fuel;
        if (fuel > fuelMaxStep) fuelMaxStep = fuel;
        latRing[latCount % latRing.length] = dtUs;
        latCount += 1;
        latSumUs += dtUs;
        if (dtUs > latMaxUs) latMaxUs = dtUs;

        const st = cur.snapshot.state;
        if (!detectedProto) {
          if (st === "h2" || st.startsWith("h2__")) {
            detectedProto = "h2";
            h2Connections += 1;
          } else if (st === "h1" || st.startsWith("h1__")) {
            detectedProto = "h1";
            h1Connections += 1;
          }
        }
        const rv = cur.snapshot.rootVars ?? {};
        const subH2 = Number(rv.__sub_h2__served ?? 0);
        const subH1 = Number(rv.__sub_h1__served ?? 0);
        if (subH2 > lastConnH2Served) {
          const d = subH2 - lastConnH2Served;
          h2Requests += d;
          requestsServed += d;
          lastConnH2Served = subH2;
        }
        if (subH1 > lastConnH1Served) {
          const d = subH1 - lastConnH1Served;
          h1Requests += d;
          requestsServed += d;
          lastConnH1Served = subH1;
        }

        applyConnEffects(cur);
      } catch (err: any) {
        errorsTotal += 1;
        options.onLog?.(`[tcp ${connId} ${peer}] error: ${err?.message ?? String(err)}`);
        session.closed = true;
        clearConnTimers();
        socket.destroy();
      }
    };

    applyConnEffects(cur);

    if (!session.closed && !cur.done && cur.snapshot.waiting?.events.includes("connected")) {
      session.dispatch({ name: "connected", args: [peer] });
    }

    socket.on("data", (chunk: Buffer) => {
      if (session.closed || cur.done) return;
      bytesIn += chunk.byteLength;
      if (binaryFrameSpec) {
        const merged = new Uint8Array(frameBuf.length + chunk.length);
        merged.set(frameBuf, 0);
        merged.set(chunk, frameBuf.length);
        frameBuf = merged;
        while (frameBuf.length > 0 && !session.closed && !cur.done) {
          const dec = decodeFrame(binaryFrameSpec, frameBuf);
          if (dec.status === "need_more") break;
          if (dec.status === "err") {
            session.closed = true;
            clearConnTimers();
            socket.destroy();
            break;
          }
          frameBuf = dec.rest;
          session.dispatch({ name: "frame", args: [dec.value] });
        }
      } else if (options.binary) {
        session.dispatch({ name: "data", args: [new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)] });
      } else {
        session.dispatch({ name: "data", args: [chunk.toString("utf8")] });
      }
    });

    socket.on("close", () => {
      connectionsClosed += 1;
      conns.delete(connId);
      clearConnTimers();
      if (!session.closed && !cur.done && cur.snapshot.waiting?.events.includes("closed")) {
        session.dispatch({ name: "closed" });
      }
      session.closed = true;
    });

    socket.on("error", () => {
      errorsTotal += 1;
      conns.delete(connId);
      clearConnTimers();
      session.closed = true;
    });
  };

  const server: Server = options.tls
    ? (createTlsServer(
        {
          key: options.tls.key,
          cert: options.tls.cert,
          ALPNProtocols: options.tls.alpnProtocols ?? ["h2", "http/1.1"],
        },
        onSocket,
      ) as unknown as Server)
    : createServer(onSocket);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : requestedPort;

  return {
    server,
    port,
    host,
    flowName: flow.name,
    connNodeName,
    connWasmBytes: connWasm.byteLength,
    actorMigrations,
    verification: verificationSummary,
    activeConnections: () => conns.size,
    stats: getStats,
    getActorSnapshot: (nodeName: string) => actors.get(nodeName)?.getSnapshot(),
    saveSnapshots,
    close: async () => {
      if (flushTimer) clearInterval(flushTimer);
      saveSnapshots();
      for (const t of allTimers) clearTimeout(t);
      allTimers.clear();
      for (const sess of conns.values()) sess.socket.destroy();
      conns.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
