import { parentPort } from "node:worker_threads";
import { runWasmThunk, type HostOptions, type Snapshot } from "./host.ts";

interface WorkerTaskMessage {
  taskIdx: number;
  mode: "parallel" | "race" | "map";
  wasmBytes: Uint8Array;
  snapshot: Snapshot;
  thunkName: string;
  env: Record<string, unknown>;
  item: unknown;
  hostOpts: HostOptions;
  cancelBuf: SharedArrayBuffer;
  winnerBuf: SharedArrayBuffer;
  remainingBuf: SharedArrayBuffer;
  doneBuf: SharedArrayBuffer;
  port: import("node:worker_threads").MessagePort;
}

if (parentPort) {
  parentPort.on("message", (msg: WorkerTaskMessage) => {
    const cancelArr = new Int32Array(msg.cancelBuf);
    const winnerArr = new Int32Array(msg.winnerBuf);
    const remainingArr = new Int32Array(msg.remainingBuf);
    const doneArr = new Int32Array(msg.doneBuf);

    let value: unknown = null;
    let ptyOutput = "";
    let error: string | undefined;

    try {
      if (Atomics.load(cancelArr, 0) !== 0) {
        value = { ok: false, error: "cancelled" };
      } else {
        const res = runWasmThunk(
          msg.wasmBytes,
          msg.snapshot,
          msg.thunkName,
          msg.env,
          msg.item,
          {
            ...msg.hostOpts,
            cancelFlag: cancelArr,
          },
        );
        value = res.value;
        ptyOutput = res.ptyOutput;

        if (
          msg.mode === "race" &&
          value &&
          typeof value === "object" &&
          (value as Record<string, unknown>).ok === true
        ) {
          const prev = Atomics.compareExchange(winnerArr, 0, -1, msg.taskIdx);
          if (prev === -1) {
            Atomics.store(cancelArr, 0, 1);
            Atomics.notify(cancelArr, 0, 1);
          }
        }
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      if (msg.mode === "race") {
        value = { ok: false, error };
      }
    }

    try {
      msg.port.postMessage({ taskIdx: msg.taskIdx, value, ptyOutput, error });
    } catch {
      // ignore port errors on shutdown
    }
    try {
      msg.port.close();
    } catch {
      // ignore
    }

    if (Atomics.sub(remainingArr, 0, 1) === 1) {
      Atomics.store(doneArr, 0, 1);
      Atomics.notify(doneArr, 0, 1);
    }
  });
}
