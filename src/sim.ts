import { generateSample } from "./codec.ts";
import {
  initMachine,
  InvariantViolationError,
  readManifest,
  stepMachine,
  verifyJournal,
  type HostOptions,
  type StepEvent,
} from "./host.ts";

export interface SimOptions {
  seed?: number;
  steps?: number;
  inputs?: Record<string, unknown>;
  hostOptions?: HostOptions;
  sampleEventArgs?: Record<string, () => unknown[]>;
}

export interface SimResult {
  ok: boolean;
  seed: number;
  stepsRun: number;
  statesVisited: string[];
  transitions: number;
  refusals: number;
  postpones: number;
  emitsCount: number;
  finalState?: string;
  violation?: {
    step: number;
    error: string;
    event: StepEvent;
    state: string;
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function simulateWasm(wasmBytes: Uint8Array, options: SimOptions = {}): SimResult {
  const seed = options.seed ?? 42;
  const maxSteps = options.steps ?? 200;
  const rng = mulberry32(seed);
  const manifest = readManifest(wasmBytes);

  const statesVisited = new Set<string>();
  let transitions = 0;
  let refusals = 0;
  let emitsCount = 0;

  let cur = initMachine(wasmBytes, options.inputs ?? {}, options.hostOptions ?? {});
  statesVisited.add(cur.snapshot.state);
  emitsCount += cur.emits.length;

  const allEventNames = Array.from(
    new Set([
      ...manifest.accepts,
      ...manifest.states.flatMap((s) => s.events.filter((e) => e !== "*")),
      "__fuzz_unexpected__",
    ]),
  );

  let stepsRun = 0;
  for (let i = 0; i < maxSteps; i++) {
    if (cur.done) {
      // Restart from init to explore multiple trajectories within one sim run!
      cur = initMachine(wasmBytes, options.inputs ?? {}, options.hostOptions ?? {});
      statesVisited.add(cur.snapshot.state);
      emitsCount += cur.emits.length;
    }

    const waitingTimers = cur.snapshot.waiting?.timers ?? [];
    const waitingEvents = cur.snapshot.waiting?.events.filter((e) => e !== "*") ?? [];

    // 70% choose a valid/timer event for current state, 30% inject arbitrary/out-of-order/fuzz event!
    let ev: StepEvent;
    const roll = rng();
    if (waitingTimers.length > 0 && roll < 0.2) {
      const tm = waitingTimers[Math.floor(rng() * waitingTimers.length)];
      ev = { name: tm.id, args: [] };
    } else if (waitingEvents.length > 0 && roll < 0.75) {
      const name = waitingEvents[Math.floor(rng() * waitingEvents.length)];
      ev = { name, args: buildArgs(name, manifest, rng, options.sampleEventArgs) };
    } else if (allEventNames.length > 0) {
      const name = allEventNames[Math.floor(rng() * allEventNames.length)];
      ev = { name, args: buildArgs(name, manifest, rng, options.sampleEventArgs) };
    } else {
      break;
    }

    stepsRun++;
    const prevState = cur.snapshot.state;
    try {
      const next = stepMachine(wasmBytes, cur.snapshot, ev, options.hostOptions ?? {});
      const jCheck = verifyJournal(next.snapshot.journal);
      if (!jCheck.ok) {
        return {
          ok: false,
          seed,
          stepsRun,
          statesVisited: Array.from(statesVisited),
          transitions,
          refusals,
          postpones: next.snapshot.journal.filter((j) => j.kind === "postpone").length,
          emitsCount,
          violation: { step: stepsRun, error: jCheck.error ?? "Journal corrupt", event: ev, state: prevState },
        };
      }
      if (!next.ok) refusals++;
      if (next.snapshot.state !== prevState) transitions++;
      statesVisited.add(next.snapshot.state);
      emitsCount += next.emits.length;
      cur = next;
    } catch (err: any) {
      return {
        ok: false,
        seed,
        stepsRun,
        statesVisited: Array.from(statesVisited),
        transitions,
        refusals,
        postpones: cur.snapshot.journal.filter((j) => j.kind === "postpone").length,
        emitsCount,
        violation: {
          step: stepsRun,
          error: err instanceof InvariantViolationError ? err.message : String(err?.message ?? err),
          event: ev,
          state: prevState,
        },
      };
    }
  }

  return {
    ok: true,
    seed,
    stepsRun,
    statesVisited: Array.from(statesVisited),
    transitions,
    refusals,
    postpones: cur.snapshot.journal.filter((j) => j.kind === "postpone").length,
    emitsCount,
    finalState: cur.snapshot.state,
  };
}

function buildArgs(
  eventName: string,
  manifest: ReturnType<typeof readManifest>,
  rng: () => number,
  custom?: Record<string, () => unknown[]>,
): unknown[] {
  if (custom?.[eventName]) return custom[eventName]();
  if (manifest.grammars.length > 0 && rng() < 0.5) {
    const g = manifest.grammars[Math.floor(rng() * manifest.grammars.length)];
    return [generateSample(g, rng)];
  }
  const vals = ["ok", "bad", "alice", 1, 42, "HELLO/1"];
  return [vals[Math.floor(rng() * vals.length)], vals[Math.floor(rng() * vals.length)]];
}
