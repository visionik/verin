import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import type { Program } from "./ast.ts";
import { check } from "./checker.ts";
import { decodeFrame, encodeFrame, type FrameSpec } from "./codec.ts";
import {
  createLiveMachine,
  readManifest,
  type HostOptions,
  type LiveMachine,
  type Snapshot,
  type StepEvent,
  type StepResult,
} from "./host.ts";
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
  onLog?: (msg: string) => void;
}

export interface TcpServerHandle {
  server: Server;
  port: number;
  host: string;
  activeConnections: () => number;
  close: () => Promise<void>;
}

export interface TcpFlowServerOptions extends TcpServerOptions {
  flowName?: string;
  /** Optional path to persist singleton actor snapshots across server restarts. */
  snapshotPath?: string;
  /** Optional WASM compiler options (`mode`, `fuelMetering`) for compiled flow nodes. */
  emitOptions?: EmitWasmOptions;
}

export interface TcpFlowServerHandle extends TcpServerHandle {
  flowName: string;
  connNodeName: string;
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
  const hostOptions: HostOptions = { recordJournal: false, ...options.hostOptions };
  const binaryFrameSpec: FrameSpec | undefined =
    manifest.accepts.includes("frame") && manifest.frames.length > 0 ? manifest.frames[0] : undefined;

  const sockets = new Set<Socket>();
  const allTimers = new Set<ReturnType<typeof setTimeout>>();

  const onSocket = (socket: Socket) => {
    sockets.add(socket);
    const peer = `${socket.remoteAddress ?? "unknown"}:${socket.remotePort ?? 0}`;
    const connTimers: Array<ReturnType<typeof setTimeout>> = [];
    let closed = false;
    let frameBuf: Uint8Array = new Uint8Array(0);

    const clearConnTimers = () => {
      for (const t of connTimers) {
        clearTimeout(t);
        allTimers.delete(t);
      }
      connTimers.length = 0;
    };

    const live: LiveMachine = createLiveMachine(wasmBytes, inputs, hostOptions);
    let cur: StepResult = live.initialResult;

    const applyEffects = (res: StepResult) => {
      for (const em of res.emits) {
        if (em.port === "send") {
          const payload = em.args[0];
          if (payload instanceof Uint8Array) {
            socket.write(payload);
          } else if (Array.isArray(payload)) {
            socket.write(Uint8Array.from(payload as number[]));
          } else if (binaryFrameSpec && payload && typeof payload === "object") {
            socket.write(encodeFrame(binaryFrameSpec, payload as Record<string, unknown>));
          } else {
            socket.write(String(payload ?? ""), "utf8");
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
        cur = live.step(ev);
        applyEffects(cur);
      } catch (err: any) {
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
      sockets.delete(socket);
      clearConnTimers();
      if (!closed && !cur.done && cur.snapshot.waiting?.events.includes("closed")) {
        dispatch({ name: "closed" });
      }
      closed = true;
    });

    socket.on("error", () => {
      sockets.delete(socket);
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

  // Compile all named machines & protocols, inheriting top-level uses/fns/frames/grammars
  const compiled = new Map<string, Uint8Array>();
  for (const m of program.machines) {
    const subProg: Program = {
      ...m.program,
      uses: Array.from(new Set([...program.uses, ...m.program.uses])),
      policies: [...(program.policies ?? []), ...(m.program.policies ?? [])],
      fns: [...program.fns, ...m.program.fns],
      frames: [...program.frames, ...m.program.frames],
      grammars: [...program.grammars, ...m.program.grammars],
    };
    const checked = check(subProg);
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    if (errs.length > 0) throw new Error(`Machine '${m.name}' check failed: ${errs.map((e) => e.message).join("; ")}`);
    compiled.set(m.name, emitWasm(checked, options.emitOptions));
  }
  for (const p of program.protocols) {
    const subProg: Program = {
      ...p.program,
      uses: Array.from(new Set([...program.uses, ...p.program.uses])),
      policies: [...(program.policies ?? []), ...(p.program.policies ?? [])],
      fns: [...program.fns, ...p.program.fns],
      frames: [...program.frames, ...p.program.frames],
      grammars: [...program.grammars, ...p.program.grammars],
    };
    const checked = check(subProg);
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    if (errs.length > 0) throw new Error(`Protocol '${p.name}' check failed: ${errs.map((e) => e.message).join("; ")}`);
    compiled.set(p.name, emitWasm(checked, options.emitOptions));
  }

  // Locate the per-connection TCP protocol node (accepts `data` or `frame` and emits `send`)
  let connNodeName: string | undefined;
  for (const node of flow.nodes) {
    const wasm = compiled.get(node.machine);
    if (!wasm) throw new Error(`Flow node '${node.name}' references unknown machine '${node.machine}'`);
    const manifest = readManifest(wasm);
    if (
      (manifest.accepts.includes("data") || manifest.accepts.includes("frame")) &&
      manifest.emits.includes("send")
    ) {
      connNodeName = node.name;
      break;
    }
  }
  if (!connNodeName) {
    throw new Error(
      `Flow '${flow.name}' has no TCP connection protocol node (expected a protocol accepting 'data' or 'frame' and emitting 'send')`,
    );
  }

  // Load saved singleton snapshots if provided
  let savedSnapshots: Record<string, Snapshot> = {};
  if (options.snapshotPath && existsSync(options.snapshotPath)) {
    savedSnapshots = JSON.parse(readFileSync(options.snapshotPath, "utf8")) as Record<string, Snapshot>;
  }

  // Boot singleton shared actors (every node other than the dynamic TCP connection pool)
  const actors = new Map<string, LiveMachine>();
  for (const node of flow.nodes) {
    if (node.name === connNodeName) continue;
    const wasm = compiled.get(node.machine)!;
    const restored = savedSnapshots[node.name];
    actors.set(node.name, createLiveMachine(wasm, options.inputs ?? {}, hostOptions, restored));
  }

  const saveSnapshots = () => {
    if (!options.snapshotPath) return;
    const out: Record<string, Snapshot> = {};
    for (const [name, actor] of actors) out[name] = actor.getSnapshot();
    writeFileSync(options.snapshotPath, JSON.stringify(out, null, 2));
  };

  interface ConnSession {
    connId: string;
    socket: Socket;
    live: LiveMachine;
    timers: Array<ReturnType<typeof setTimeout>>;
    closed: boolean;
    dispatch: (ev: StepEvent) => void;
  }

  const connWasm = compiled.get(flow.nodes.find((n) => n.name === connNodeName)!.machine)!;
  const connManifest = readManifest(connWasm);
  const binaryFrameSpec: FrameSpec | undefined =
    connManifest.accepts.includes("frame") && connManifest.frames.length > 0 ? connManifest.frames[0] : undefined;

  const conns = new Map<string, ConnSession>();
  const allTimers = new Set<ReturnType<typeof setTimeout>>();
  let nextConnSeq = 1;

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
      if (res.emits.length > 0) {
        routeFrom(toNode, res.emits);
      }
    } catch (err: any) {
      options.onLog?.(`[actor ${toNode}] error: ${err?.message ?? String(err)}`);
    }
  };

  const server = createServer((socket) => {
    const connId = `conn-${nextConnSeq++}`;
    const peer = `${socket.remoteAddress ?? "unknown"}:${socket.remotePort ?? 0}`;
    const live = createLiveMachine(connWasm, { ...(options.inputs ?? {}), connId }, hostOptions);
    let cur: StepResult = live.initialResult;
    let frameBuf: Uint8Array = new Uint8Array(0);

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
      const forwardEmits: Array<{ port: string; args: unknown[] }> = [];
      for (const em of res.emits) {
        if (em.port === "send") {
          const payload = em.args[0];
          if (payload instanceof Uint8Array) {
            socket.write(payload);
          } else if (binaryFrameSpec && payload && typeof payload === "object") {
            socket.write(encodeFrame(binaryFrameSpec, payload as Record<string, unknown>));
          } else {
            socket.write(String(payload ?? ""), "utf8");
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
        cur = live.step(ev);
        applyConnEffects(cur);
      } catch (err: any) {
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
      } else {
        session.dispatch({ name: "data", args: [chunk.toString("utf8")] });
      }
    });

    socket.on("close", () => {
      conns.delete(connId);
      clearConnTimers();
      if (!session.closed && !cur.done && cur.snapshot.waiting?.events.includes("closed")) {
        session.dispatch({ name: "closed" });
      }
      session.closed = true;
    });

    socket.on("error", () => {
      conns.delete(connId);
      clearConnTimers();
      session.closed = true;
    });
  });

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
    activeConnections: () => conns.size,
    getActorSnapshot: (nodeName: string) => actors.get(nodeName)?.getSnapshot(),
    saveSnapshots,
    close: async () => {
      saveSnapshots();
      for (const t of allTimers) clearTimeout(t);
      allTimers.clear();
      for (const sess of conns.values()) sess.socket.destroy();
      conns.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
