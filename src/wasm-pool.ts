import { availableParallelism } from "node:os";
import { isMainThread, MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import type { HostOptions, Snapshot } from "./host.ts";

export interface WasmPoolTask {
  thunkName: string;
  branchName?: string;
  env: Record<string, unknown>;
  item?: unknown;
}

export interface WasmPoolRequest {
  mode: "parallel" | "race" | "map";
  wasmBytes: Uint8Array;
  snapshot: Snapshot;
  tasks: WasmPoolTask[];
  hostOpts: HostOptions;
  cancelFlag?: Int32Array;
}

export interface WasmPoolTaskOutcome {
  taskIdx: number;
  value: unknown;
  ptyOutput: string;
  error?: string;
}

export interface WasmPoolResponse {
  outcomes: WasmPoolTaskOutcome[];
  winnerIdx: number;
}

let poolWorkers: Worker[] | null = null;
let rrCursor = 0;

export function isWasmWorkerPoolAvailable(): boolean {
  return isMainThread && typeof SharedArrayBuffer === "function";
}

function getPoolWorkers(desiredCount: number): Worker[] {
  const envW = process.env.VERIN_WORKERS ? Number.parseInt(process.env.VERIN_WORKERS, 10) : NaN;
  const maxW = Number.isInteger(envW) && envW >= 2 ? Math.min(envW, 32) : Math.min(Math.max(4, availableParallelism()), 16);
  const target = Math.min(maxW, Math.max(2, desiredCount));

  if (!poolWorkers) poolWorkers = [];
  const workerFile = import.meta.url.endsWith(".ts") ? "./wasm-pool-worker.ts" : "./wasm-pool-worker.js";
  const workerUrl = new URL(workerFile, import.meta.url);

  while (poolWorkers.length < target) {
    const w = new Worker(workerUrl);
    w.unref();
    w.on("exit", () => {
      if (poolWorkers) {
        const idx = poolWorkers.indexOf(w);
        if (idx >= 0) poolWorkers.splice(idx, 1);
      }
    });
    poolWorkers.push(w);
  }
  return poolWorkers;
}

export function runWasmPoolSync(req: WasmPoolRequest): WasmPoolResponse {
  const count = req.tasks.length;
  if (count === 0) return { outcomes: [], winnerIdx: -1 };

  const workers = getPoolWorkers(count);
  const doneBuf = new SharedArrayBuffer(4);
  const doneArr = new Int32Array(doneBuf);
  const remainingBuf = new SharedArrayBuffer(4);
  const remainingArr = new Int32Array(remainingBuf);
  Atomics.store(remainingArr, 0, count);
  const winnerBuf = new SharedArrayBuffer(4);
  const winnerArr = new Int32Array(winnerBuf);
  Atomics.store(winnerArr, 0, -1);

  const cancelBuf =
    req.mode !== "race" && req.cancelFlag && req.cancelFlag.buffer instanceof SharedArrayBuffer
      ? req.cancelFlag.buffer
      : new SharedArrayBuffer(4);

  const channels = Array.from({ length: count }, () => new MessageChannel());
  const startOffset = rrCursor;
  rrCursor = (rrCursor + count) % workers.length;

  for (let i = 0; i < count; i++) {
    const task = req.tasks[i]!;
    const w = workers[(startOffset + i) % workers.length]!;
    const ch = channels[i]!;
    w.postMessage(
      {
        taskIdx: i,
        mode: req.mode,
        wasmBytes: req.wasmBytes,
        snapshot: req.snapshot,
        thunkName: task.thunkName,
        env: task.env,
        item: task.item ?? null,
        hostOpts: req.hostOpts,
        cancelBuf,
        winnerBuf,
        remainingBuf,
        doneBuf,
        port: ch.port2,
      },
      [ch.port2],
    );
  }

  while (Atomics.load(doneArr, 0) === 0) {
    Atomics.wait(doneArr, 0, 0, 50);
  }

  const outcomes: WasmPoolTaskOutcome[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const ch = channels[i]!;
    const msg = receiveMessageOnPort(ch.port1);
    ch.port1.close();
    outcomes[i] = (msg?.message as WasmPoolTaskOutcome | undefined) ?? {
      taskIdx: i,
      value: null,
      ptyOutput: "",
      error: "Worker returned no outcome",
    };
  }

  const winnerIdx = Atomics.load(winnerArr, 0);
  return { outcomes, winnerIdx };
}
