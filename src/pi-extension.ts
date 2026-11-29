/**
 * Native in-process Pi (`pi.dev`) extension for Verin (`pi install npm:verin-lang`).
 *
 * Registers zero-MCP, zero-subprocess capability-sandboxed WASM tools directly on Pi's ExtensionAPI:
 *  - `verin_run`: compile & execute `.verin` scripts in a read-only fuel-metered WASM sandbox
 *  - `verin_verify`: BFS formal model checker + plain-English counterexample explanations
 *  - `verin_trace`: multi-step statechart debugger with var diffs & `@timer` stepping
 *  - `verin_diff`: semantic workflow upgrade compatibility auditor
 * Plus `/verin-sandbox` (toggles Pi active tools into/out of strict Verin Code-Mode) and `/verin-doctor`.
 */
import { resolve } from "node:path";
import { parse } from "./parser.ts";
import { check } from "./checker.ts";
import { emitWasm } from "./wasm-emit.ts";
import { createLiveMachine, readManifest } from "./host.ts";
import { verifyWasm, formatVerifyExplanation } from "./verify.ts";
import { diffManifests, formatSemanticDiff } from "./diff.ts";
import { traceExecution, formatTraceTimeline } from "./trace.ts";
import { runDoctor, formatDoctorReport } from "./doctor.ts";

export interface PiToolResult {
  content: Array<{ type: "text"; text: string }>;
  details?: Record<string, unknown>;
}

export interface PiExtensionContext {
  cwd?: string;
  ui?: {
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
  };
}

export interface PiToolDef {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (partial: PiToolResult) => void,
    ctx?: PiExtensionContext,
  ) => Promise<PiToolResult>;
}

export interface PiCommandDef {
  description: string;
  handler: (args: string, ctx?: PiExtensionContext) => Promise<void> | void;
}

export interface PiExtensionApi {
  registerTool: (def: PiToolDef) => void;
  registerCommand?: (name: string, def: PiCommandDef) => void;
  getActiveTools?: () => string[];
  setActiveTools?: (tools: string[]) => void;
}

const VERIN_TOOLS = ["verin_run", "verin_verify", "verin_trace", "verin_diff"] as const;
const MAX_SOURCE_BYTES = 131_072;
const MAX_OUTPUT_BYTES = 65_536;

const PURE_CAPS = new Set(["data", "json", "math", "bytes", "crypto", "path", "ip", "re"]);

function parseEnvCaps(): { rawCaps: string[]; allow: string[]; fsReadOnly: boolean } {
  const raw = process.env.VERIN_PI_CAPS;
  const tokens =
    raw && raw.trim()
      ? raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : ["fs:ro"];
  const allow = new Set<string>();
  let fsReadOnly = true;
  for (const t of tokens) {
    const lc = t.toLowerCase();
    if (lc === "fs:ro" || lc === "fs=ro") {
      allow.add("fs");
      fsReadOnly = true;
    } else if (lc === "fs:rw" || lc === "fs=rw" || lc === "fs") {
      allow.add("fs");
      fsReadOnly = false;
    } else {
      allow.add(lc.split(":")[0]);
    }
  }
  return { rawCaps: tokens, allow: [...allow], fsReadOnly };
}

function getSource(params: Record<string, unknown>): string {
  const s = params.source ?? params.script ?? params.code;
  if (typeof s !== "string" || !s.trim()) {
    throw new Error("Missing required non-empty 'source' string.");
  }
  if (Buffer.byteLength(s, "utf8") > MAX_SOURCE_BYTES) {
    throw new Error(`Source exceeds ${MAX_SOURCE_BYTES} byte limit.`);
  }
  return s;
}

function formatJsonResult(payload: Record<string, unknown>): PiToolResult {
  let text = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(text, "utf8") > MAX_OUTPUT_BYTES) {
    text = text.slice(0, MAX_OUTPUT_BYTES) + "\n... (truncated at 64KB output cap)";
  }
  return { content: [{ type: "text", text }], details: payload };
}

export default function verinPiExtension(pi: PiExtensionApi): void {
  const capsPolicy = parseEnvCaps();
  const allowSet = new Set(capsPolicy.allow);
  let sandboxActive = false;
  let savedTools: string[] | null = null;

  pi.registerTool({
    name: "verin_run",
    label: "Verin WASM Run",
    description:
      "Compile and execute a `.verin` script in-process inside a capability-sandboxed WebAssembly VM (default caps: fs:ro, hard fuel cap, SHA-256 audit hash). Ideal for multi-file codebase audits, log/CSV/JSON analysis, and safe read-only scripting without invoking bash.",
    parameters: {
      type: "object",
      properties: {
        source: { type: "string", description: "Verin source code (e.g. starting with `use fs` and ending with `return ...`)." },
        inputs: { type: "object", description: "Optional input key-value map for `input` declarations." },
        fuelLimit: { type: "number", description: "Optional compute fuel cap (default 2,000,000, max 5,000,000)." },
      },
      required: ["source"],
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      try {
        const source = getSource(params);
        const cwd = resolve(ctx?.cwd || process.cwd());
        const inputs = (params.inputs && typeof params.inputs === "object" ? params.inputs : {}) as Record<string, unknown>;
        const fuelLimit = Math.min(5_000_000, Math.max(1000, Number(params.fuelLimit ?? 2_000_000)));

        const checked = check(parse(source));
        const wasm = emitWasm(checked, { mode: "safe" });
        const manifest = readManifest(wasm);
        const denied = (manifest.capabilities ?? []).filter((c: string) => !PURE_CAPS.has(c) && !allowSet.has(c));
        if (denied.length > 0) {
          return formatJsonResult({
            ok: false,
            error: `Capability denied by Verin Pi sandbox policy: [${denied.join(", ")}] (allowed: [${capsPolicy.rawCaps.join(", ")}])`,
          });
        }
        const live = createLiveMachine(wasm, inputs, {
          cwd,
          mode: "safe",
          allow: capsPolicy.allow,
          fsReadOnly: capsPolicy.fsReadOnly,
          fuelLimit,
          recordJournal: true,
        });
        const snap = live.snapshot;
        const lastJournal = Array.isArray(snap.journal) && snap.journal.length > 0 ? snap.journal[snap.journal.length - 1] : null;
        const payload = {
          ok: true,
          done: Boolean(snap.done),
          state: snap.state,
          output: snap.output,
          fuelUsed: live.initialResult?.fuelUsed ?? 0,
          wasmBytes: wasm.byteLength,
          capabilities: manifest.capabilities ?? [],
          allowCaps: capsPolicy.rawCaps,
          journalHash: lastJournal?.hash ?? null,
        };
        return formatJsonResult(payload);
      } catch (err: any) {
        return formatJsonResult({ ok: false, error: err?.message ?? String(err) });
      }
    },
  });

  pi.registerTool({
    name: "verin_verify",
    label: "Verin Verify",
    description:
      "Run exhaustive/bounded BFS formal model checking on a `.verin` statechart to verify `invariant` safety and `eventually` liveness properties, returning plain-English counterexample traces on violation.",
    parameters: {
      type: "object",
      properties: {
        source: { type: "string", description: "Verin statechart source code to formally verify." },
        maxStates: { type: "number", description: "Maximum state-space nodes to explore (default 2000, max 10000)." },
        maxDepth: { type: "number", description: "Maximum BFS depth (default 16, max 32)." },
      },
      required: ["source"],
    },
    async execute(_id, params) {
      try {
        const source = getSource(params);
        const maxStates = Math.min(10_000, Math.max(10, Number(params.maxStates ?? 2000)));
        const maxDepth = Math.min(32, Math.max(1, Number(params.maxDepth ?? 16)));
        const checked = check(parse(source));
        const wasm = emitWasm(checked, { mode: "safe" });
        const result = verifyWasm(wasm, { maxStates, maxDepth });
        const explanation = formatVerifyExplanation(result);
        return formatJsonResult({
          ok: result.ok,
          exhaustive: Boolean(result.exhaustive),
          statesExplored: result.statesExplored,
          explanation,
          result,
        });
      } catch (err: any) {
        return formatJsonResult({ ok: false, error: err?.message ?? String(err) });
      }
    },
  });

  pi.registerTool({
    name: "verin_trace",
    label: "Verin Trace",
    description:
      "Execute a `.verin` statechart through a sequence of events and `@timer` ticks, returning per-step state transitions, exact variable diffs, emitted events, fuel used, and waiting events.",
    parameters: {
      type: "object",
      properties: {
        source: { type: "string", description: "Verin statechart source code." },
        inputs: { type: "object", description: "Optional startup input map." },
        events: {
          type: "array",
          items: { type: "string" },
          description: "Ordered events to dispatch (e.g. `['approve', '@timer', 'ship']`).",
        },
        strict: { type: "boolean", description: "Fail if any event is refused." },
      },
      required: ["source"],
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      try {
        const source = getSource(params);
        const cwd = resolve(ctx?.cwd || process.cwd());
        const inputs = (params.inputs && typeof params.inputs === "object" ? params.inputs : {}) as Record<string, unknown>;
        const rawEvents = Array.isArray(params.events) ? params.events.slice(0, 64) : [];
        const events = rawEvents.map((e) =>
          typeof e === "string" ? { name: e, args: [] } : { name: String((e as any).name ?? ""), args: Array.isArray((e as any).args) ? (e as any).args : [] },
        );
        const trace = traceExecution(source, {
          inputs,
          events,
          strict: Boolean(params.strict),
          hostOptions: { cwd, allow: capsPolicy.allow, fsReadOnly: capsPolicy.fsReadOnly, fuelLimit: 2_000_000 },
        });
        return formatJsonResult({
          ok: true,
          timeline: formatTraceTimeline(trace),
          trace,
        });
      } catch (err: any) {
        return formatJsonResult({ ok: false, error: err?.message ?? String(err) });
      }
    },
  });

  pi.registerTool({
    name: "verin_diff",
    label: "Verin Diff",
    description:
      "Compare two versions of a durable `.verin` workflow (`oldSource` vs `newSource`) to detect breaking state removals, required input additions, capability escalations, and invariant regressions.",
    parameters: {
      type: "object",
      properties: {
        oldSource: { type: "string", description: "Baseline `.verin` workflow source." },
        newSource: { type: "string", description: "Candidate upgraded `.verin` workflow source." },
      },
      required: ["oldSource", "newSource"],
    },
    async execute(_id, params) {
      try {
        const oldSrc = String(params.oldSource ?? params.before ?? "");
        const newSrc = String(params.newSource ?? params.after ?? "");
        if (!oldSrc.trim() || !newSrc.trim()) {
          throw new Error("Both 'oldSource' and 'newSource' are required.");
        }
        const oldWasm = emitWasm(check(parse(oldSrc)), { mode: "safe" });
        const newWasm = emitWasm(check(parse(newSrc)), { mode: "safe" });
        const diff = diffManifests(readManifest(oldWasm), readManifest(newWasm));
        return formatJsonResult({
          ok: true,
          compatible: diff.compatible,
          summary: formatSemanticDiff(diff),
          diff,
        });
      } catch (err: any) {
        return formatJsonResult({ ok: false, error: err?.message ?? String(err) });
      }
    },
  });

  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("verin-sandbox", {
      description: "Toggle strict Verin Code-Mode (replaces raw bash/write/edit with sandboxed in-process Verin WASM tools)",
      async handler(args, ctx) {
        if (typeof pi.setActiveTools !== "function") {
          ctx?.ui?.notify?.("Active tool switching is not supported by this Pi version.", "warning");
          return;
        }
        const mode = (args || "").trim().toLowerCase();
        const enable = mode === "on" ? true : mode === "off" ? false : !sandboxActive;
        if (enable) {
          if (!sandboxActive && typeof pi.getActiveTools === "function") {
            savedTools = [...pi.getActiveTools()];
          }
          pi.setActiveTools([...VERIN_TOOLS]);
          sandboxActive = true;
          ctx?.ui?.notify?.(`Verin strict sandbox ON (active tools: ${VERIN_TOOLS.join(", ")}; caps: ${capsPolicy.rawCaps.join(",")})`, "info");
        } else {
          if (savedTools) pi.setActiveTools(savedTools);
          sandboxActive = false;
          ctx?.ui?.notify?.("Verin strict sandbox OFF (restored previous active tools).", "info");
        }
      },
    });

    pi.registerCommand("verin-doctor", {
      description: "Run Verin runtime, toolchain, and workspace health diagnostics (pass 'verify' to also BFS-verify all .verin files)",
      async handler(args, ctx) {
        const verifyFiles = (args || "").trim().toLowerCase() === "verify";
        const report = runDoctor({ dir: ctx?.cwd || process.cwd(), scanFiles: true, verifyFiles });
        ctx?.ui?.notify?.(formatDoctorReport(report), report.ok ? "info" : "warning");
      },
    });
  }
}
