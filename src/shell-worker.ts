import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";

export interface ShellExecRequest {
  cmd: string;
  args: string[];
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
  stderrTailBytes?: number;
  killGraceMs?: number;
  cancelFlag?: Int32Array;
}

export interface ShellExecResult {
  ok: boolean;
  code: number;
  exitCode: number;
  stdout: string;
  stderr: string;
  reason?: "timeout" | "cancelled";
}

const DEFAULT_STDERR_TAIL_BYTES = 16384;
const DEFAULT_KILL_GRACE_MS = 2000;

function resolveEnvPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 && n <= 16 * 1024 * 1024 ? n : fallback;
}

const WORKER_SCRIPT = `
const { parentPort } = require("node:worker_threads");
const { spawn } = require("node:child_process");

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const TRUNC_PREFIX = "[stderr truncated]\\n";

function killGroup(pid, sig) {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform !== "win32") {
      process.kill(-pid, sig);
    } else {
      process.kill(pid, sig);
    }
  } catch {}
}

function pgrpAlive(pid) {
  if (!pid || pid <= 0 || process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

parentPort.on("message", (req) => {
  const {
    cmd,
    args,
    cwd,
    stdin,
    timeoutMs,
    stderrTailBytes,
    killGraceMs,
    doneBuf,
    cancelBuf,
    port,
  } = req;

  const doneArr = new Int32Array(doneBuf);
  const cancelArr = cancelBuf ? new Int32Array(cancelBuf) : null;

  const finish = (result) => {
    try { port.postMessage(result); } catch {}
    try { port.close(); } catch {}
    Atomics.store(doneArr, 0, 1);
    Atomics.notify(doneArr, 0, 1);
  };

  if (cancelArr && Atomics.load(cancelArr, 0) !== 0) {
    finish({
      ok: false,
      code: -1,
      exitCode: -1,
      stdout: "",
      stderr: "",
      reason: Atomics.load(cancelArr, 0) === 2 ? "timeout" : "cancelled",
    });
    return;
  }

  const errCap = Math.max(1, stderrTailBytes | 0);
  const errRing = Buffer.allocUnsafe(errCap);
  let errHead = 0;
  let errLen = 0;
  let errWrapped = false;

  const pushStderr = (chunk) => {
    const n = chunk.length;
    if (n === 0) return;
    if (n >= errCap) {
      chunk.copy(errRing, 0, n - errCap, n);
      errHead = 0;
      errLen = errCap;
      errWrapped = true;
      return;
    }
    let off = 0;
    while (off < n) {
      const pos = (errHead + errLen) % errCap;
      const avail = errCap - pos;
      let take = Math.min(n - off, avail);
      if (errLen < errCap) {
        take = Math.min(take, errCap - errLen);
        chunk.copy(errRing, pos, off, off + take);
        errLen += take;
      } else {
        chunk.copy(errRing, errHead, off, off + take);
        errHead = (errHead + take) % errCap;
        errWrapped = true;
      }
      off += take;
    }
  };

  const linearizeStderr = () => {
    if (errLen === 0) return "";
    if (!errWrapped) return errRing.subarray(0, errLen).toString("utf8");
    const first = errRing.subarray(errHead, errCap);
    const second = errRing.subarray(0, errHead);
    return TRUNC_PREFIX + Buffer.concat([first, second]).toString("utf8");
  };

  const outChunks = [];
  let outBytes = 0;
  let finished = false;
  let stopReason = null;
  let killStarted = false;
  let timeoutTimer = null;
  let graceTimer = null;
  let cancelPoll = null;
  let spawnErrMsg = "";

  const clearTimers = () => {
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    if (cancelPoll) { clearInterval(cancelPoll); cancelPoll = null; }
  };

  let child;
  try {
    child = spawn(cmd, args, {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    finish({
      ok: false,
      code: -1,
      exitCode: -1,
      stdout: "",
      stderr: String(err && err.message ? err.message : err),
    });
    return;
  }

  const triggerKill = (reason) => {
    if (finished) return;
    if (!stopReason) stopReason = reason;
    if (killStarted) return;
    killStarted = true;
    const pid = child.pid;
    killGroup(pid, "SIGTERM");
    graceTimer = setTimeout(() => {
      graceTimer = null;
      killGroup(pid, "SIGKILL");
      try { child.kill("SIGKILL"); } catch {}
    }, Math.max(1, killGraceMs | 0));
  };

  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      triggerKill("timeout");
    }, Math.max(1, Math.ceil(timeoutMs)));
  }

  if (cancelArr) {
    cancelPoll = setInterval(() => {
      const c = Atomics.load(cancelArr, 0);
      if (c !== 0) {
        triggerKill(c === 2 ? "timeout" : "cancelled");
      }
    }, 10);
  }

  if (child.stdout) {
    child.stdout.on("data", (chunk) => {
      if (outBytes < MAX_STDOUT_BYTES) {
        const take = Math.min(chunk.length, MAX_STDOUT_BYTES - outBytes);
        outChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
        outBytes += take;
      }
    });
  }

  if (child.stderr) {
    child.stderr.on("data", (chunk) => {
      pushStderr(chunk);
    });
  }

  if (child.stdin) {
    child.stdin.on("error", () => {});
    if (typeof stdin === "string" && stdin.length > 0) {
      child.stdin.end(stdin, "utf8");
    } else {
      child.stdin.end();
    }
  }

  child.on("error", (err) => {
    spawnErrMsg = String(err && err.message ? err.message : err);
    if (!finished) {
      finished = true;
      clearTimers();
      finish({
        ok: false,
        code: -1,
        exitCode: -1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: linearizeStderr() || spawnErrMsg,
        ...(stopReason ? { reason: stopReason } : {}),
      });
    }
  });

  child.on("close", (code, signal) => {
    if (finished) return;
    const pid = child.pid;
    const finalize = () => {
      if (finished) return;
      finished = true;
      clearTimers();
      const stdout = Buffer.concat(outChunks).toString("utf8");
      const stderr = linearizeStderr() || spawnErrMsg;
      if (stopReason) {
        finish({
          ok: false,
          code: -1,
          exitCode: -1,
          stdout,
          stderr,
          reason: stopReason,
        });
        return;
      }
      const exitCode = typeof code === "number" ? code : signal ? 128 : 1;
      finish({
        ok: exitCode === 0,
        code: exitCode,
        exitCode,
        stdout,
        stderr,
      });
    };

    if (stopReason && pgrpAlive(pid)) {
      /* Ensure no detached-stdio grandchildren outlive the cancelled/timed-out process group */
      killGroup(pid, "SIGKILL");
      setTimeout(() => {
        if (pgrpAlive(pid)) killGroup(pid, "SIGKILL");
        finalize();
      }, 20);
      return;
    }
    finalize();
  });
});
`;

let sharedWorker: Worker | null = null;

function getShellWorker(): Worker {
  if (sharedWorker) return sharedWorker;
  const w = new Worker(WORKER_SCRIPT, { eval: true });
  w.unref();
  w.on("exit", () => {
    if (sharedWorker === w) sharedWorker = null;
  });
  sharedWorker = w;
  return w;
}

export function runShellSync(req: ShellExecRequest): ShellExecResult {
  const stderrTailBytes =
    req.stderrTailBytes && req.stderrTailBytes > 0
      ? req.stderrTailBytes
      : resolveEnvPositiveInt("VERIN_STDERR_TAIL_BYTES", DEFAULT_STDERR_TAIL_BYTES);
  const killGraceMs =
    req.killGraceMs && req.killGraceMs > 0
      ? req.killGraceMs
      : resolveEnvPositiveInt("VERIN_KILL_GRACE_MS", DEFAULT_KILL_GRACE_MS);

  if (req.cancelFlag && Atomics.load(req.cancelFlag, 0) !== 0) {
    return {
      ok: false,
      code: -1,
      exitCode: -1,
      stdout: "",
      stderr: "",
      reason: Atomics.load(req.cancelFlag, 0) === 2 ? "timeout" : "cancelled",
    };
  }

  const worker = getShellWorker();
  const doneBuf = new SharedArrayBuffer(4);
  const doneArr = new Int32Array(doneBuf);
  const { port1, port2 } = new MessageChannel();

  const cancelBuf =
    req.cancelFlag && req.cancelFlag.buffer instanceof SharedArrayBuffer
      ? req.cancelFlag.buffer
      : null;

  worker.postMessage(
    {
      cmd: req.cmd,
      args: req.args,
      cwd: req.cwd,
      stdin: req.stdin,
      timeoutMs: req.timeoutMs,
      stderrTailBytes,
      killGraceMs,
      doneBuf,
      cancelBuf,
      port: port2,
    },
    [port2],
  );

  while (Atomics.load(doneArr, 0) === 0) {
    Atomics.wait(doneArr, 0, 0, 100);
  }

  const msg = receiveMessageOnPort(port1);
  port1.close();
  if (!msg || !msg.message) {
    return {
      ok: false,
      code: -1,
      exitCode: -1,
      stdout: "",
      stderr: "Shell worker returned no result",
    };
  }
  return msg.message as ShellExecResult;
}
