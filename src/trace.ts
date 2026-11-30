import { performance } from "node:perf_hooks";
import { check } from "./checker.ts";
import {
  evalView,
  evalViews,
  initMachine,
  readManifest,
  stepMachine,
  type EmittedEvent,
  type HostOptions,
  type Snapshot,
  type StepEvent,
} from "./host.ts";
import { resolveProgramImports } from "./modules.ts";
import { parse } from "./parser.ts";
import { isInternalCompilerVar } from "./target.ts";
import { emitWasm, type EmitWasmOptions } from "./wasm-emit.ts";

export interface TraceVarDiff {
  scope: "var" | "state";
  name: string;
  before: unknown;
  after: unknown;
}

export interface TraceStep {
  step: number;
  kind: "init" | "event";
  event?: string;
  eventArgs?: unknown[];
  fromState: string | null;
  toState: string;
  stateArgs: Record<string, unknown>;
  accepted: boolean;
  refused?: {
    reason: string;
    allowedEvents: string[];
  };
  fuelUsed: number;
  wallMs: number;
  varDiffs: TraceVarDiff[];
  emits: EmittedEvent[];
  waitingEvents: string[];
  waitingTimers: string[];
  done: boolean;
  output?: unknown;
}

export interface TraceOptions {
  label?: string;
  baseDir?: string;
  inputs?: Record<string, unknown>;
  events?: StepEvent[];
  views?: Array<{ name: string; args?: unknown[] }>;
  hostOptions?: HostOptions;
  emitOptions?: EmitWasmOptions;
  includeInternalVars?: boolean;
}

export interface TraceReport {
  label: string;
  wasmBytes: number;
  capabilities: string[];
  totalSteps: number;
  totalFuel: number;
  totalWallMs: number;
  finalState: string;
  done: boolean;
  eventuallySatisfied: boolean;
  allAccepted: boolean;
  output?: unknown;
  finalVars: Record<string, unknown>;
  bitsets?: Record<string, Array<{ name: string; mask: number }>>;
  varBitsets?: Record<string, string>;
  views: Record<string, unknown>;
  steps: TraceStep[];
}

function stableValJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function computeVarDiffs(prev: Snapshot | null, next: Snapshot, includeInternal = false): TraceVarDiff[] {
  const diffs: TraceVarDiff[] = [];
  const compareScope = (
    scope: "var" | "state",
    beforeMap: Record<string, unknown>,
    afterMap: Record<string, unknown>,
  ) => {
    const keys = new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)]);
    for (const k of Array.from(keys).sort()) {
      if (!includeInternal && isInternalCompilerVar(k)) continue;
      const hasBefore = Object.prototype.hasOwnProperty.call(beforeMap, k);
      const hasAfter = Object.prototype.hasOwnProperty.call(afterMap, k);
      const bVal = hasBefore ? beforeMap[k] : undefined;
      const aVal = hasAfter ? afterMap[k] : undefined;
      if (!prev) {
        if (hasAfter) diffs.push({ scope, name: k, before: undefined, after: aVal });
      } else if (hasBefore !== hasAfter || stableValJson(bVal) !== stableValJson(aVal)) {
        diffs.push({ scope, name: k, before: bVal, after: aVal });
      }
    }
  };
  compareScope("var", prev?.rootVars ?? {}, next.rootVars ?? {});
  compareScope("state", prev?.stateVars ?? {}, next.stateVars ?? {});
  return diffs;
}

export function traceExecution(source: string, options: TraceOptions = {}): TraceReport {
  const ast = parse(source);
  const resolved = resolveProgramImports(ast, options.baseDir ?? process.cwd());
  const checked = check(resolved);
  const errs = checked.diagnostics.filter((d) => d.severity === "error");
  if (errs.length > 0) {
    throw new Error(errs.map((e) => e.message).join("; "));
  }
  const wasm = emitWasm(checked, options.emitOptions ?? { mode: "safe" });
  const manifest = readManifest(wasm);
  const hostOpts: HostOptions = { mode: "safe", ...(options.hostOptions ?? {}) };

  const steps: TraceStep[] = [];
  let totalFuel = 0;
  let totalWallMs = 0;

  const t0 = performance.now();
  let cur = initMachine(wasm, options.inputs ?? {}, hostOpts);
  const wall0 = performance.now() - t0;
  totalFuel += cur.fuelUsed;
  totalWallMs += wall0;

  steps.push({
    step: 0,
    kind: "init",
    fromState: null,
    toState: cur.snapshot.state,
    stateArgs: cur.snapshot.stateArgs ?? {},
    accepted: !cur.refused,
    refused: cur.refused
      ? { reason: cur.refused.reason, allowedEvents: Array.from(new Set(cur.refused.allowedEvents)) }
      : undefined,
    fuelUsed: cur.fuelUsed,
    wallMs: wall0,
    varDiffs: computeVarDiffs(null, cur.snapshot, Boolean(options.includeInternalVars)),
    emits: cur.emits ?? [],
    waitingEvents: Array.from(new Set(cur.snapshot.waiting?.events ?? [])),
    waitingTimers: (cur.snapshot.waiting?.timers ?? []).map((t) => `${t.kind} ${t.durationRaw}`),
    done: cur.done,
    output: cur.output,
  });

  const events = options.events ?? [];
  for (let i = 0; i < events.length; i++) {
    const rawEv = events[i];
    const prevSnap = cur.snapshot;
    let ev = rawEv;
    let displayEvent = rawEv.name;
    if (rawEv.name === "@timer") {
      const tmr = prevSnap.waiting?.timers?.[0];
      if (tmr) {
        ev = { name: tmr.id, args: rawEv.args ?? [] };
        displayEvent = `@timer(${tmr.kind} ${tmr.durationRaw})`;
      }
    }
    const ts = performance.now();
    const next = stepMachine(wasm, prevSnap, ev, hostOpts);
    const wMs = performance.now() - ts;
    totalFuel += next.fuelUsed;
    totalWallMs += wMs;

    steps.push({
      step: i + 1,
      kind: "event",
      event: displayEvent,
      eventArgs: rawEv.args ?? [],
      fromState: prevSnap.state,
      toState: next.snapshot.state,
      stateArgs: next.snapshot.stateArgs ?? {},
      accepted: !next.refused,
      refused: next.refused
        ? { reason: next.refused.reason, allowedEvents: Array.from(new Set(next.refused.allowedEvents)) }
        : undefined,
      fuelUsed: next.fuelUsed,
      wallMs: wMs,
      varDiffs: computeVarDiffs(prevSnap, next.snapshot, Boolean(options.includeInternalVars)),
      emits: next.emits ?? [],
      waitingEvents: Array.from(new Set(next.snapshot.waiting?.events ?? [])),
      waitingTimers: (next.snapshot.waiting?.timers ?? []).map((t) => `${t.kind} ${t.durationRaw}`),
      done: next.done,
      output: next.output,
    });

    cur = next;
  }

  const views: Record<string, unknown> = {};
  if (options.views && options.views.length > 0) {
    for (const v of options.views) {
      views[v.name] = evalView(wasm, cur.snapshot, v.name, v.args ?? [], hostOpts);
    }
  } else if ((manifest.views?.length ?? 0) > 0) {
    try {
      Object.assign(views, evalViews(wasm, cur.snapshot, hostOpts));
    } catch {
      // Parameterized views require explicit --view args; ignore auto-eval failures.
    }
  }

  const includeInternal = Boolean(options.includeInternalVars);
  const rawFinalVars = { ...(cur.snapshot.rootVars ?? {}), ...(cur.snapshot.stateVars ?? {}) };
  const finalVars: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawFinalVars)) {
    if (!includeInternal && isInternalCompilerVar(k)) continue;
    finalVars[k] = v;
  }

  const bitsets: Record<string, Array<{ name: string; mask: number }>> = {};
  const varBitsets: Record<string, string> = {};
  if (manifest.bitsets?.length) {
    for (const bs of manifest.bitsets) {
      bitsets[bs.name] = bs.flags.map((f) => ({ name: f.name, mask: f.mask }));
    }
    for (const v of manifest.vars ?? []) {
      if (v.typeName && bitsets[v.typeName]) varBitsets[v.name] = v.typeName;
    }
  }

  return {
    label: options.label ?? "<inline>",
    wasmBytes: wasm.byteLength,
    capabilities: manifest.capabilities,
    totalSteps: steps.length,
    totalFuel,
    totalWallMs,
    finalState: cur.snapshot.state,
    done: cur.done,
    eventuallySatisfied: cur.eventuallySatisfied,
    allAccepted: steps.every((s) => s.accepted),
    output: cur.output,
    finalVars,
    ...(Object.keys(varBitsets).length > 0 ? { bitsets, varBitsets } : {}),
    views,
    steps,
  };
}

function fmtShort(v: unknown): string {
  const s = typeof v === "string" ? JSON.stringify(v) : stableValJson(v);
  return s.length > 72 ? s.slice(0, 69) + "..." : s;
}

function fmtTraceVarVal(name: string, v: unknown, report: TraceReport): string {
  const bsName = report.varBitsets?.[name];
  const flags = bsName ? report.bitsets?.[bsName] : undefined;
  if (flags && typeof v === "number") {
    const active = flags.filter((f) => (v & f.mask) !== 0).map((f) => f.name);
    const hex = "0x" + (v >>> 0).toString(16).padStart(2, "0");
    return `${hex} [${active.length > 0 ? active.join(", ") : "none"}]`;
  }
  return fmtShort(v);
}

export function formatTraceTimeline(report: TraceReport, opts: { compact?: boolean } = {}): string {
  const compact = Boolean(opts.compact);
  const lines: string[] = [];
  lines.push(
    `Verin Trace: ${report.label} (${report.totalSteps} step${report.totalSteps === 1 ? "" : "s"}, ${report.totalFuel} fuel, ${report.totalWallMs.toFixed(2)}ms, ${report.wasmBytes}B wasm)`,
  );
  if (!compact) lines.push("-".repeat(78));

  for (const s of report.steps) {
    const label =
      s.kind === "init"
        ? "init"
        : s.event?.startsWith("@timer(") && (s.eventArgs?.length ?? 0) === 0
          ? s.event
          : `${s.event}(${(s.eventArgs ?? []).map(fmtShort).join(", ")})`;
    const stateArgsStr =
      Object.keys(s.stateArgs).length > 0
        ? `(${Object.entries(s.stateArgs).map(([k, v]) => `${k}=${fmtShort(v)}`).join(", ")})`
        : "";
    const transition =
      s.fromState === null
        ? `-> ${s.toState}${stateArgsStr}`
        : s.accepted
          ? `${s.fromState} -> ${s.toState}${stateArgsStr}`
          : `${s.fromState} [REFUSED]`;
    const tag = s.accepted && s.done ? " [FINAL]" : "";
    lines.push(
      compact
        ? `[${s.step}] ${label} | ${transition} (${s.fuelUsed}f)${tag}`
        : `[${s.step}] ${label.padEnd(28)} ${transition.padEnd(26)} (${s.fuelUsed} fuel, ${s.wallMs.toFixed(2)}ms)${tag}`,
    );

    const indent = compact ? "  " : "    ";
    if (s.refused) {
      lines.push(`${indent}refused: ${s.refused.reason}`);
      if (s.refused.allowedEvents.length > 0) {
        lines.push(`${indent}allowed: ${s.refused.allowedEvents.join(", ")}`);
      }
    }
    if (s.varDiffs.length > 0) {
      const parts = s.varDiffs.map((d) =>
        d.before === undefined
          ? `${d.name}=${fmtTraceVarVal(d.name, d.after, report)}`
          : `${d.name}: ${fmtTraceVarVal(d.name, d.before, report)} -> ${fmtTraceVarVal(d.name, d.after, report)}`,
      );
      lines.push(`${indent}${compact ? "vars: " : "vars:    "}${parts.join(", ")}`);
    }
    if (s.emits.length > 0) {
      const em = s.emits.map((e) => `${e.port}(${(e.args ?? []).map(fmtShort).join(", ")})`);
      lines.push(`${indent}${compact ? "emit: " : "emit:    "}${em.join(", ")}`);
    }
    if (s.output !== undefined) {
      lines.push(`${indent}${compact ? "out: " : "output:  "}${fmtShort(s.output)}`);
    }
    if (!s.done && (s.waitingEvents.length > 0 || s.waitingTimers.length > 0)) {
      const w = [
        ...s.waitingEvents.map((e) => `on ${e}`),
        ...s.waitingTimers,
      ];
      lines.push(`${indent}${compact ? "next: " : "next:    "}${w.join(" | ")}`);
    }
  }

  if (!compact) lines.push("-".repeat(78));
  const viewKeys = Object.keys(report.views);
  if (viewKeys.length > 0) {
    lines.push(`Views: ${viewKeys.map((k) => `${k}=${fmtShort(report.views[k])}`).join(", ")}`);
  }
  lines.push(
    `Final: state=${report.finalState} done=${report.done} allAccepted=${report.allAccepted} totalFuel=${report.totalFuel}`,
  );
  return lines.join("\n");
}
