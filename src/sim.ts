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
      const rawName = waitingEvents[Math.floor(rng() * waitingEvents.length)];
      const concreteName = expandWildcardEvent(rawName, rng);
      ev = { name: concreteName, args: buildArgs(rawName, cur.snapshot.state, manifest, rng, options.sampleEventArgs) };
    } else if (allEventNames.length > 0) {
      const rawName = allEventNames[Math.floor(rng() * allEventNames.length)];
      const concreteName = expandWildcardEvent(rawName, rng);
      ev = { name: concreteName, args: buildArgs(rawName, cur.snapshot.state, manifest, rng, options.sampleEventArgs) };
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

function expandWildcardEvent(rawName: string, rng: () => number): string {
  if (!rawName.endsWith(".*")) return rawName;
  const prefix = rawName.slice(0, -1); // keeps trailing '.'
  const suffixes = ["sim", "timeout", "io", "net", "fault"];
  return prefix + suffixes[Math.floor(rng() * suffixes.length)];
}

function sampleTypedArg(
  typeName: string | undefined,
  manifest: ReturnType<typeof readManifest>,
  rng: () => number,
): unknown {
  const tn = (typeName ?? "").trim();
  const bs = manifest.bitsets?.find((b) => b.name === tn);
  if (bs) {
    const masks = [0, bs.allMask, ...bs.flags.map((f) => f.mask)];
    if (rng() < 0.3) return Math.floor(rng() * (bs.allMask + 1));
    return masks[Math.floor(rng() * masks.length)];
  }
  if (tn === "bool") return rng() < 0.5;
  if (tn === "u8" || tn === "u16" || tn === "u32" || tn === "u64") {
    const vals = [0, 1, 2, 7, 15, 42, 128, 255];
    return vals[Math.floor(rng() * vals.length)];
  }
  if (tn === "int" || tn === "i8" || tn === "i16" || tn === "i32" || tn === "i64") {
    const vals = [0, 1, -1, 2, 5, 10, 42, 100, -10];
    return vals[Math.floor(rng() * vals.length)];
  }
  if (tn === "float" || tn === "f32" || tn === "f64") {
    const vals = [0, 0.5, 1, -1, 3.14, 100];
    return vals[Math.floor(rng() * vals.length)];
  }
  if (tn === "str" || tn === "string") {
    if (manifest.grammars.length > 0 && rng() < 0.5) {
      const g = manifest.grammars[Math.floor(rng() * manifest.grammars.length)];
      return generateSample(g, rng);
    }
    const vals = ["ok", "bad", "alice", "", "err-1", "HELLO/1"];
    return vals[Math.floor(rng() * vals.length)];
  }
  const vals = ["ok", "bad", "alice", 1, 42, "HELLO/1"];
  return vals[Math.floor(rng() * vals.length)];
}

function buildArgs(
  eventName: string,
  currentState: string,
  manifest: ReturnType<typeof readManifest>,
  rng: () => number,
  custom?: Record<string, () => unknown[]>,
): unknown[] {
  if (custom?.[eventName]) return custom[eventName]();
  const curSt = manifest.states.find((s) => s.name === currentState);
  const paramSpecs =
    curSt?.eventParams?.[eventName] ??
    manifest.states.find((s) => s.eventParams?.[eventName])?.eventParams?.[eventName];
  if (paramSpecs) {
    if (paramSpecs.length === 0) return [];
    return paramSpecs.map((p) => sampleTypedArg(p.typeName, manifest, rng));
  }
  if (manifest.grammars.length > 0 && rng() < 0.5) {
    const g = manifest.grammars[Math.floor(rng() * manifest.grammars.length)];
    return [generateSample(g, rng)];
  }
  const vals = ["ok", "bad", "alice", 1, 42, "HELLO/1"];
  return [vals[Math.floor(rng() * vals.length)], vals[Math.floor(rng() * vals.length)]];
}
