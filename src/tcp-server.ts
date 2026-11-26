import { createServer, type Server, type Socket } from "node:net";
import { decodeFrame, encodeFrame, type FrameSpec } from "./codec.ts";
import { initMachine, readManifest, stepMachine, type HostOptions, type StepEvent, type StepResult } from "./host.ts";

export interface TcpServerOptions {
  port?: number;
  host?: string;
  inputs?: Record<string, unknown>;
  hostOptions?: HostOptions;
  onLog?: (msg: string) => void;
}

export interface TcpServerHandle {
  server: Server;
  port: number;
  host: string;
  activeConnections: () => number;
  close: () => Promise<void>;
}

/**
 * Zero-dependency raw TCP host adapter (`node:net`) for StateScript protocols.
 * Runs one isolated compiled `.wasm` statechart snapshot per TCP connection:
 * - Dispatches `connected(peer)`, `data(chunk)` (or decoded `frame(pkt)` if a binary `frame`
 *   and `accept frame` are declared), `closed`, and real `after`/`every` idle timers.
 * - Executes emitted `send(payload)` and `close` actions directly on the TCP socket.
 */
export async function serveTcpWasm(
  wasmBytes: Uint8Array,
  options: TcpServerOptions = {},
): Promise<TcpServerHandle> {
  const manifest = readManifest(wasmBytes);
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const inputs = options.inputs ?? {};
  const hostOptions = options.hostOptions ?? {};
  const binaryFrameSpec: FrameSpec | undefined =
    manifest.accepts.includes("frame") && manifest.frames.length > 0 ? manifest.frames[0] : undefined;

  const sockets = new Set<Socket>();
  const allTimers = new Set<ReturnType<typeof setTimeout>>();

  const server = createServer((socket) => {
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

    let cur: StepResult = initMachine(wasmBytes, inputs, hostOptions);

    const applyEffects = (res: StepResult) => {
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
          if (!closed && !cur.done) {
            dispatch({ name: tm.id });
          }
        }, tm.durationMs);
        handle.unref();
        connTimers.push(handle);
        allTimers.add(handle);
      }
    };

    const dispatch = (ev: StepEvent) => {
      if (closed || cur.done) return;
      try {
        cur = stepMachine(wasmBytes, cur.snapshot, ev, hostOptions);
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
