import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createLiveMachine, type EmittedEvent, type HostOptions, type LiveMachine, type StepEvent } from "./host.ts";

export interface StdioProtocolOptions {
  cwd?: string;
  env?: Record<string, string>;
  inputs?: Record<string, unknown>;
  hostOptions?: HostOptions;
  onEmit?: (em: EmittedEvent) => void;
  onStderr?: (chunk: string) => void;
}

export interface StdioProtocolHandle {
  child: ChildProcessWithoutNullStreams;
  live: LiveMachine;
  sendEvent: (ev: StepEvent) => void;
  waitForEmit: (port: string, timeoutMs?: number) => Promise<EmittedEvent>;
  close: () => Promise<void>;
}

/**
 * Drives any Sans-I/O NDJSON/JSON-RPC StateScript `.wasm` protocol (such as `packages/acp/client.st`)
 * over a real child process's stdin/stdout pipes.
 * - Writes every `emit send(line)` to child stdin (`line + "\n"`).
 * - Dispatches `started`, incoming stdout lines as `msg(line)`, `exited(code)`, and real `after` timers.
 */
export function runStdioProtocol(
  wasmBytes: Uint8Array,
  command: string,
  args: string[] = [],
  options: StdioProtocolOptions = {},
): StdioProtocolHandle {
  const child = spawn(command, args, {
    cwd: options.cwd ?? process.cwd(),
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const live = createLiveMachine(wasmBytes, options.inputs ?? {}, {
    recordJournal: false,
    ...(options.hostOptions ?? {}),
  });

  const waiters = new Map<string, Array<(em: EmittedEvent) => void>>();
  const bufferedEmits = new Map<string, EmittedEvent[]>();
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  let closed = false;
  let lineBuf = "";

  const clearTimers = () => {
    for (const t of timers) clearTimeout(t);
    timers.length = 0;
  };

  const deliverEmit = (em: EmittedEvent) => {
    if (em.port === "send") {
      if (!child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.write(`${String(em.args[0] ?? "")}\n`, "utf8");
      }
      return;
    }
    options.onEmit?.(em);
    const q = waiters.get(em.port);
    if (q && q.length > 0) {
      const fn = q.shift()!;
      fn(em);
    } else {
      const buf = bufferedEmits.get(em.port) ?? [];
      buf.push(em);
      bufferedEmits.set(em.port, buf);
    }
  };

  const applyRes = (res: ReturnType<LiveMachine["step"]>) => {
    for (const em of res.emits) deliverEmit(em);
    clearTimers();
    if (res.done) {
      closed = true;
      if (!child.killed) child.kill();
      return;
    }
    for (const tm of res.snapshot.waiting?.timers ?? []) {
      const h = setTimeout(() => {
        if (!closed && !live.snapshot.done) sendEvent({ name: tm.id });
      }, tm.durationMs);
      h.unref();
      timers.push(h);
    }
  };

  const sendEvent = (ev: StepEvent) => {
    if (closed || live.snapshot.done) return;
    const res = live.step(ev);
    applyRes(res);
  };

  applyRes(live.initialResult);
  if (live.snapshot.waiting?.events.includes("started")) {
    sendEvent({ name: "started" });
  }

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    lineBuf += chunk;
    let idx: number;
    while ((idx = lineBuf.indexOf("\n")) !== -1) {
      const line = lineBuf.slice(0, idx).replace(/\r$/, "");
      lineBuf = lineBuf.slice(idx + 1);
      if (line.trim().length > 0) sendEvent({ name: "msg", args: [line] });
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => options.onStderr?.(chunk));

  child.on("close", (code) => {
    clearTimers();
    if (!closed && !live.snapshot.done && live.snapshot.waiting?.events.includes("exited")) {
      sendEvent({ name: "exited", args: [code ?? 0] });
    }
    closed = true;
  });

  return {
    child,
    live,
    sendEvent,
    waitForEmit(port: string, timeoutMs = 5000): Promise<EmittedEvent> {
      const existing = bufferedEmits.get(port);
      if (existing && existing.length > 0) {
        return Promise.resolve(existing.shift()!);
      }
      return new Promise<EmittedEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for emit '${port}' after ${timeoutMs}ms`));
        }, timeoutMs);
        const list = waiters.get(port) ?? [];
        list.push((em) => {
          clearTimeout(timer);
          resolve(em);
        });
        waiters.set(port, list);
      });
    },
    async close(): Promise<void> {
      clearTimers();
      if (!closed && !live.snapshot.done && live.snapshot.waiting?.events.includes("shutdown")) {
        sendEvent({ name: "shutdown" });
      }
      closed = true;
      if (!child.killed) {
        child.stdin.end();
        child.kill();
      }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.killed) resolve();
        else child.once("close", () => resolve());
      });
    },
  };
}
