import { availableParallelism } from "node:os";
import type { Expr, FlowDecl, FlowEdgeDecl, FlowNodeDecl, FlowPlacementDecl, NodeCapAttenuation, Program, SemanticEdgeVerb, SuperviseEscalate, SuperviseStrategy } from "./ast.ts";
import { check, lowerNodeCapAttenuation, type Diagnostic } from "./checker.ts";
import { checkMachineContract, expandTraits } from "./compose.ts";
import { buildPolicyTable, type PolicyTable } from "./policy.ts";
import { emitWasm } from "./wasm-emit.ts";
import {
  cancelMachine,
  initMachine,
  stepMachine,
  type EmittedEvent,
  type HostOptions,
  type Snapshot,
  type StepEvent,
} from "./host.ts";

export function resolveReplicaCount(replicas: number | "auto", override?: number): number {
  if (override !== undefined && Number.isInteger(override) && override >= 1) return override;
  if (replicas === "auto") {
    const envVal = process.env.VERIN_WORKERS ? Number(process.env.VERIN_WORKERS) : NaN;
    if (Number.isInteger(envVal) && envVal >= 1) return envVal;
    return Math.max(1, availableParallelism());
  }
  return Math.max(1, replicas);
}

export function mergeCapAttenuation(
  outer?: NodeCapAttenuation,
  inner?: NodeCapAttenuation,
): NodeCapAttenuation | undefined {
  if (!outer && !inner) return undefined;
  const out: NodeCapAttenuation = {};
  const narrow = (a?: string[], b?: string[]): string[] | undefined => {
    if (a === undefined) return b ? [...b] : undefined;
    if (b === undefined) return [...a];
    // Monotonic narrowing: inner cannot add entries outside outer
    const setA = new Set(a);
    return b.filter((x) => setA.has(x));
  };
  if (outer?.shAllow !== undefined || inner?.shAllow !== undefined) out.shAllow = narrow(outer?.shAllow, inner?.shAllow);
  if (outer?.fsReadOnly !== undefined || inner?.fsReadOnly !== undefined) out.fsReadOnly = narrow(outer?.fsReadOnly, inner?.fsReadOnly);
  if (outer?.fsAllow !== undefined || inner?.fsAllow !== undefined) out.fsAllow = narrow(outer?.fsAllow, inner?.fsAllow);
  if (outer?.webAllow !== undefined || inner?.webAllow !== undefined) out.webAllow = narrow(outer?.webAllow, inner?.webAllow);
  if (outer?.netListen !== undefined || inner?.netListen !== undefined) out.netListen = narrow(outer?.netListen, inner?.netListen);
  return out;
}

export interface FlowNodeRuntime {
  name: string;
  machineName: string;
  wasm: Uint8Array;
  replicas: number;
  hostOptions: HostOptions;
  snapshot: Snapshot | null; // null if dormant (waiting on `triggers`)
  gatedBy: Set<string>;
  dormant: boolean;
  cancelled: boolean;
  restarts: number;
  maxRestarts: number;
  ptyOutput: string;
}

export interface FlowQueue {
  wireIndex: number;
  fromNode: string;
  fromPort: string;
  toNode: string;
  toPort: string;
  verb: SemanticEdgeVerb;
  cap: number;
  overflow: "block" | "drop_oldest" | "drop_newest";
  items: StepEvent[];
  dropped: number;
}

export interface FlowTraceEntry {
  step: number;
  verb: SemanticEdgeVerb;
  from: string;
  to: string;
  event: string;
  args: unknown[];
}

export interface FlowSupervisionEvent {
  node: string;
  strategy: SuperviseStrategy;
  restartedNodes: string[];
  escalated?: SuperviseEscalate;
  reason: string;
  timestamp: number;
}

export interface FlowRunResult {
  flowName: string;
  halted?: boolean;
  draining?: boolean;
  supervisionLog?: FlowSupervisionEvent[];
  nodes: Record<
    string,
    {
      state: string | null;
      done: boolean;
      cancelled: boolean;
      dormant: boolean;
      gated: boolean;
      output: unknown;
      rootVars: Record<string, unknown>;
      ptyOutput: string;
      restarts: number;
    }
  >;
  trace: FlowTraceEntry[];
  droppedPackets: number;
  zeroCopyTransfers?: number;
  placements?: Record<string, { target: "cpu" | "pool" | "gpu"; index: number }>;
  mermaid: string;
}

function evalConstExpr(expr: Expr): unknown {
  switch (expr.kind) {
    case "int":
    case "float":
    case "bool":
      return expr.value;
    case "null":
      return null;
    case "raw":
    case "bytes":
      return expr.value;
    case "string":
      return expr.parts.map((p) => (p.kind === "text" ? p.value : "")).join("");
    default:
      return undefined;
  }
}

function resolveEdgeConfig(
  wire: FlowEdgeDecl,
  edgeDefs: Map<string, Array<{ key: string; value: Expr }>>,
  policyTable: PolicyTable,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (wire.edgeTypeName) {
    for (const ent of edgeDefs.get(wire.edgeTypeName) ?? []) {
      out[ent.key === "buffer" ? "cap" : ent.key] = evalConstExpr(ent.value);
    }
  }
  if (wire.policyRef) {
    const resolved = policyTable.resolveRefAs(wire.policyRef, "channel");
    if (resolved) {
      for (const [k, v] of Object.entries(resolved.args)) {
        const val = evalConstExpr(v.value);
        out[k === "buffer" ? "cap" : k] = val;
      }
    }
  }
  for (const ent of wire.config) {
    out[ent.key === "buffer" ? "cap" : ent.key] = evalConstExpr(ent.value);
  }
  return out;
}

export function flowToMermaid(flow: FlowDecl): string {
  const lines: string[] = ["flowchart LR"];
  if (flow.supervise) {
    const s = flow.supervise;
    lines.push(`  %% supervise: strategy=${s.strategy} maxRestarts=${s.maxRestarts} window=${s.windowMs}ms onEscalate=${s.onEscalate}`);
  }
  const placeByNode = new Map<string, FlowPlacementDecl>();
  for (const pl of flow.placements ?? []) placeByNode.set(pl.node, pl);
  for (const n of flow.nodes) {
    const pl = placeByNode.get(n.name);
    const plBadge = pl ? ` @${pl.target}(${pl.deviceOrWorkers})` : "";
    const label =
      n.replicas === "auto" || n.replicas > 1
        ? `${n.name}["${n.name}: ${n.machine} x${n.replicas}${plBadge}"]`
        : `${n.name}["${n.name}: ${n.machine}${plBadge}"]`;
    lines.push(`  ${label}`);
  }
  for (const w of flow.wires) {
    const srcLabel = w.from.port ? `.${w.from.port}` : "";
    for (const t of w.targets) {
      const dstLabel = t.port ? `.${t.port}` : "";
      const portInfo =
        srcLabel && dstLabel
          ? ` (${srcLabel} -> ${dstLabel})`
          : srcLabel || dstLabel
            ? ` (${srcLabel || dstLabel})`
            : "";
      const edgeLabel = `${w.verb}${portInfo}`;
      let arrow = "-->";
      switch (w.verb) {
        case "feeds": arrow = "==>"; break;
        case "informs": arrow = "-.->"; break;
        case "cancels": arrow = "--x"; break;
        case "gates": arrow = "--o"; break;
        case "supervises": arrow = "-.-o"; break;
        case "compensates": arrow = "-.->"; break;
        case "exchanges": arrow = "<-->"; break;
        case "triggers": arrow = "-->"; break;
      }
      lines.push(`  ${w.from.node} ${arrow}|"${edgeLabel}"| ${t.node}`);
    }
  }
  return lines.join("\n") + "\n";
}

export class FlowRunner {
  readonly flow: FlowDecl;
  readonly nodes = new Map<string, FlowNodeRuntime>();
  readonly nodePlacements = new Map<string, FlowPlacementDecl>();
  readonly queues: FlowQueue[] = [];
  readonly trace: FlowTraceEntry[] = [];
  readonly supervisionLog: FlowSupervisionEvent[] = [];
  zeroCopyTransfers = 0;
  halted = false;
  draining = false;
  private restartTimestamps: number[] = [];
  private program: Program;
  private hostOptions: HostOptions;
  private edgeConfigs: Record<string, unknown>[];
  private stepCount = 0;

  constructor(
    program: Program,
    flowName?: string,
    hostOptions: HostOptions & { bindings?: Record<string, string> } = {},
  ) {
    this.program = program;
    this.hostOptions = hostOptions;
    const rawFlow = flowName ? program.flows.find((f) => f.name === flowName) : program.flows[0];
    if (!rawFlow) throw new Error(`Flow '${flowName ?? "<default>"}' not found in program`);

    // Resolve parameterized flow bindings (`flow Checkout(gw: PaymentGateway = StripeGateway())`)
    const paramNodes: FlowNodeDecl[] = [];
    for (const fp of rawFlow.params ?? []) {
      const boundMachineName = hostOptions.bindings?.[fp.name] ?? fp.defaultMachine;
      if (!boundMachineName) {
        throw new Error(`Missing machine binding for flow parameter '${fp.name}' in flow '${rawFlow.name}'`);
      }
      if (fp.contractName) {
        const mDecl = program.machines.find((m) => m.name === boundMachineName);
        if (!mDecl) throw new Error(`Bound machine '${boundMachineName}' for parameter '${fp.name}' not found`);
        const contractDiags: Array<{ severity: "error" | "warning"; message: string }> = [];
        const expanded = expandTraits(mDecl.program, program.traits ?? [], contractDiags);
        checkMachineContract({ ...mDecl, contract: fp.contractName }, expanded, program.contracts ?? [], contractDiags);
        const errs = contractDiags.filter((d) => d.severity === "error");
        if (errs.length > 0) {
          throw new Error(`Flow parameter '${fp.name}' contract check failed: ${errs.map((e) => e.message).join("; ")}`);
        }
      }
      paramNodes.push({
        name: fp.name,
        machine: boundMachineName,
        args: fp.defaultArgs,
        namedArgs: fp.defaultNamedArgs,
        replicas: 1,
        span: fp.span,
      });
    }
    const flow: FlowDecl = { ...rawFlow, nodes: [...paramNodes, ...rawFlow.nodes] };
    this.flow = flow;
    for (const pl of flow.placements ?? []) {
      this.nodePlacements.set(pl.node, pl);
    }

    const edgeDefs = new Map(program.edges.map((e) => [e.name, e.config]));
    const policyTable = buildPolicyTable(program);
    this.edgeConfigs = flow.wires.map((w) => resolveEdgeConfig(w, edgeDefs, policyTable));

    // Compile all named machines & protocols into isolated .wasm modules
    const compiled = new Map<string, Uint8Array>();
    for (const m of program.machines) {
      const subProg: Program = {
        ...m.program,
        uses: Array.from(new Set([...program.uses, ...m.program.uses])),
        policies: [...(program.policies ?? []), ...(m.program.policies ?? [])],
        traits: [...(program.traits ?? []), ...(m.program.traits ?? [])],
        contracts: [...(program.contracts ?? []), ...(m.program.contracts ?? [])],
        machines: [...program.machines, ...m.program.machines],
        fns: [...program.fns, ...m.program.fns],
        frames: [...program.frames, ...m.program.frames],
        grammars: [...program.grammars, ...m.program.grammars],
      };
      const checked = check(subProg);
      const errs = checked.diagnostics.filter((d) => d.severity === "error");
      if (errs.length > 0) throw new Error(`Machine '${m.name}' check failed: ${errs.map((e) => e.message).join("; ")}`);
      compiled.set(m.name, emitWasm(checked));
    }
    for (const p of program.protocols) {
      const subProg: Program = {
        ...p.program,
        uses: Array.from(new Set([...program.uses, ...p.program.uses])),
        policies: [...(program.policies ?? []), ...(p.program.policies ?? [])],
        traits: [...(program.traits ?? []), ...(p.program.traits ?? [])],
        contracts: [...(program.contracts ?? []), ...(p.program.contracts ?? [])],
        machines: [...program.machines, ...p.program.machines],
        fns: [...program.fns, ...p.program.fns],
        frames: [...program.frames, ...p.program.frames],
        grammars: [...program.grammars, ...p.program.grammars],
      };
      const checked = check(subProg);
      const errs = checked.diagnostics.filter((d) => d.severity === "error");
      if (errs.length > 0) throw new Error(`Protocol '${p.name}' check failed: ${errs.map((e) => e.message).join("; ")}`);
      compiled.set(p.name, emitWasm(checked));
    }

    // Determine gated and triggered nodes
    const gatedByMap = new Map<string, Set<string>>();
    const triggeredNodes = new Set<string>();
    const superviseMax = new Map<string, number>();

    flow.wires.forEach((w, idx) => {
      const cfg = this.edgeConfigs[idx];
      for (const t of w.targets) {
        if (w.verb === "gates") {
          let set = gatedByMap.get(t.node);
          if (!set) { set = new Set(); gatedByMap.set(t.node, set); }
          set.add(`${w.from.node}.${w.from.port ?? "*"}`);
        } else if (w.verb === "triggers" || w.verb === "compensates") {
          triggeredNodes.add(t.node);
        } else if (w.verb === "supervises") {
          superviseMax.set(t.node, Number(cfg.max ?? 3));
        }
      }
    });

    // Instantiate node runtimes
    for (const n of flow.nodes) {
      const wasm = compiled.get(n.machine);
      if (!wasm) throw new Error(`Flow node '${n.name}' references unknown machine '${n.machine}'`);
      const dormant = triggeredNodes.has(n.name);
      const gatedBy = gatedByMap.get(n.name) ?? new Set<string>();

      let nodeAtt = n.capAttenuation;
      if (!nodeAtt) {
        const capEntries = n.withCaps ? [...n.withCaps] : [];
        if (n.withPolicy) {
          const resolvedEntries = this.policyTable.resolveRef(n.withPolicy);
          for (const ent of resolvedEntries) {
            if (ent.kind === "caps") {
              for (const [k, v] of Object.entries(ent.args)) {
                if (v.value.kind === "call") capEntries.push({ key: k, value: v.value });
              }
            }
          }
        }
        if (capEntries.length > 0) {
          const capDiags: Diagnostic[] = [];
          nodeAtt = lowerNodeCapAttenuation(capEntries, capDiags, flow.name, n.name);
          const capErrs = capDiags.filter((d) => d.severity === "error");
          if (capErrs.length > 0) {
            throw new Error(`Invalid 'under caps(...)' on node '${n.name}': ${capErrs.map((e) => e.message).join("; ")}`);
          }
        }
      }
      const mergedAtt = mergeCapAttenuation(this.hostOptions.capAttenuation, nodeAtt);
      const nodeHostOptions: HostOptions = mergedAtt
        ? { ...this.hostOptions, capAttenuation: mergedAtt, fsReadOnly: this.hostOptions.fsReadOnly || mergedAtt.fsReadOnly !== undefined }
        : this.hostOptions;

      const rt: FlowNodeRuntime = {
        name: n.name,
        machineName: n.machine,
        wasm,
        replicas: resolveReplicaCount(n.replicas),
        hostOptions: nodeHostOptions,
        snapshot: null,
        gatedBy,
        dormant,
        cancelled: false,
        restarts: 0,
        maxRestarts: superviseMax.get(n.name) ?? 0,
        ptyOutput: "",
      };
      this.nodes.set(n.name, rt);
    }

    // Build bounded queues for dataflow (`feeds`, `informs`, `exchanges`)
    flow.wires.forEach((w, idx) => {
      const cfg = this.edgeConfigs[idx];
      if (w.verb === "feeds" || w.verb === "informs" || w.verb === "exchanges") {
        for (const t of w.targets) {
          this.queues.push({
            wireIndex: idx,
            fromNode: w.from.node,
            fromPort: w.from.port ?? "*",
            toNode: t.node,
            toPort: t.port ?? w.from.port ?? "",
            verb: w.verb,
            cap: Number(cfg.cap ?? 64),
            overflow: (cfg.overflow as FlowQueue["overflow"]) ?? (w.verb === "informs" ? "drop_oldest" : "block"),
            items: [],
            dropped: 0,
          });
        }
      }
    });

    // Boot all non-dormant, non-gated nodes immediately
    for (const n of flow.nodes) {
      const rt = this.nodes.get(n.name)!;
      if (!rt.dormant && rt.gatedBy.size === 0) {
        this.bootNode(n.name);
      }
    }
    this.drain();
  }

  private getNodeInputs(nodeName: string, extra?: Record<string, unknown>): Record<string, unknown> {
    const decl = this.flow.nodes.find((n) => n.name === nodeName)!;
    const inputs: Record<string, unknown> = {};
    for (const na of decl.namedArgs) inputs[na.name] = evalConstExpr(na.value);
    if (extra) Object.assign(inputs, extra);
    return inputs;
  }

  private bootNode(nodeName: string, extraInputs?: Record<string, unknown>): void {
    const rt = this.nodes.get(nodeName)!;
    if (rt.cancelled) return;
    rt.dormant = false;
    const res = initMachine(rt.wasm, this.getNodeInputs(nodeName, extraInputs), rt.hostOptions);
    rt.snapshot = res.snapshot;
    rt.ptyOutput += res.ptyOutput;
    this.routeEmits(nodeName, res.emits);
  }

  private handleNodeCrash(nodeName: string, err: unknown): void {
    const rt = this.nodes.get(nodeName)!;
    const reason = err instanceof Error ? err.message : String(err);
    const sup = this.flow.supervise;
    if (sup) {
      const now = this.hostOptions.clockNow ? this.hostOptions.clockNow() : Date.now();
      this.restartTimestamps = this.restartTimestamps.filter((ts) => now - ts <= sup.windowMs);
      if (this.restartTimestamps.length < sup.maxRestarts) {
        this.restartTimestamps.push(now);
        const order = this.flow.nodes.map((n) => n.name);
        const idx = order.indexOf(nodeName);
        const targets =
          sup.strategy === "oneForAll"
            ? order
            : sup.strategy === "restForOne" && idx >= 0
              ? order.slice(idx)
              : [nodeName];
        const targetSet = new Set(targets);
        for (const q of this.queues) {
          if (targetSet.has(q.toNode)) q.items.length = 0;
        }
        for (const tn of targets) {
          const nrt = this.nodes.get(tn);
          if (!nrt || nrt.cancelled) continue;
          nrt.restarts++;
          this.bootNode(tn);
        }
        this.supervisionLog.push({
          node: nodeName,
          strategy: sup.strategy,
          restartedNodes: targets,
          reason,
          timestamp: now,
        });
        return;
      }
      // Restart intensity exceeded -> escalate!
      this.supervisionLog.push({
        node: nodeName,
        strategy: sup.strategy,
        restartedNodes: [],
        escalated: sup.onEscalate,
        reason,
        timestamp: now,
      });
      if (sup.onEscalate === "halt") {
        this.halted = true;
        for (const [, nrt] of this.nodes) nrt.cancelled = true;
        throw new Error(
          `Flow '${this.flow.name}' supervision escalated (halt): exceeded ${sup.maxRestarts} restarts in ${sup.windowMs}ms on node '${nodeName}' (${reason})`,
        );
      }
      if (sup.onEscalate === "drain") {
        this.draining = true;
        return;
      }
      // "alert": log escalation and continue without crashing host
      return;
    }
    if (rt.restarts < rt.maxRestarts) {
      rt.restarts++;
      this.bootNode(nodeName);
    } else {
      throw err;
    }
  }

  send(nodeName: string, event: StepEvent): void {
    if (this.halted) throw new Error(`Flow '${this.flow.name}' is halted after supervision escalation`);
    if (this.draining) return;
    const rt = this.nodes.get(nodeName);
    if (!rt) throw new Error(`Unknown flow node '${nodeName}'`);
    if (rt.cancelled) return;
    if (rt.dormant) this.bootNode(nodeName);
    if (rt.gatedBy.size > 0 || !rt.snapshot || rt.snapshot.done) return;

    try {
      const res = stepMachine(rt.wasm, rt.snapshot, event, rt.hostOptions);
      rt.snapshot = res.snapshot;
      rt.ptyOutput += res.ptyOutput;
      this.routeEmits(nodeName, res.emits);
    } catch (err) {
      this.handleNodeCrash(nodeName, err);
    }
    this.drain();
  }

  private routeEmits(fromNode: string, emits: EmittedEvent[]): void {
    for (const em of emits) {
      this.flow.wires.forEach((w, wireIdx) => {
        if (w.from.node !== fromNode) return;
        if (w.from.port && w.from.port !== em.port) return;

        for (const t of w.targets) {
          this.stepCount++;
          this.trace.push({
            step: this.stepCount,
            verb: w.verb,
            from: `${fromNode}.${em.port}`,
            to: t.port ? `${t.node}.${t.port}` : t.node,
            event: em.port,
            args: em.args,
          });

          if (w.verb === "feeds" || w.verb === "informs" || w.verb === "exchanges") {
            const q = this.queues.find((x) => x.wireIndex === wireIdx && x.toNode === t.node);
            if (!q) continue;
            // Zero-copy direct handoff of emitted arguments without cloning when single-target
            if (w.targets.length === 1 && em.args.length > 0) this.zeroCopyTransfers++;
            const packet: StepEvent = { name: q.toPort || em.port, args: em.args };
            if (q.items.length >= q.cap) {
              if (q.overflow === "drop_oldest") {
                q.items.shift();
                q.dropped++;
                q.items.push(packet);
              } else if (q.overflow === "drop_newest") {
                q.dropped++;
              } else {
                // block: hold packet (for v0.1 scheduler, enqueue and let drain prioritize consumer)
                q.items.push(packet);
              }
            } else {
              q.items.push(packet);
            }
          } else if (w.verb === "gates") {
            const targetRt = this.nodes.get(t.node)!;
            targetRt.gatedBy.delete(`${fromNode}.${w.from.port ?? "*"}`);
            if (targetRt.gatedBy.size === 0 && !targetRt.dormant && !targetRt.snapshot && !targetRt.cancelled) {
              this.bootNode(t.node);
            }
          } else if (w.verb === "cancels") {
            const targetRt = this.nodes.get(t.node)!;
            if (!targetRt.cancelled) {
              targetRt.cancelled = true;
              if (targetRt.snapshot && !targetRt.snapshot.done) {
                const cancelled = cancelMachine(targetRt.wasm, targetRt.snapshot, `cancelled by ${fromNode}.${em.port}`, targetRt.hostOptions);
                targetRt.snapshot = cancelled.snapshot;
                targetRt.ptyOutput += cancelled.ptyOutput;
              }
            }
          } else if (w.verb === "triggers" || w.verb === "compensates") {
            const targetRt = this.nodes.get(t.node)!;
            if (targetRt.dormant && !targetRt.cancelled) {
              this.bootNode(t.node);
            }
            if (t.port && targetRt.snapshot && !targetRt.snapshot.done) {
              const res = stepMachine(targetRt.wasm, targetRt.snapshot, { name: t.port, args: em.args }, targetRt.hostOptions);
              targetRt.snapshot = res.snapshot;
              targetRt.ptyOutput += res.ptyOutput;
              this.routeEmits(t.node, res.emits);
            }
          }
        }
      });
    }
  }

  drain(maxSteps = 256): void {
    for (let i = 0; i < maxSteps; i++) {
      let progressed = false;
      for (const q of this.queues) {
        if (q.items.length === 0) continue;
        const target = this.nodes.get(q.toNode)!;
        if (target.cancelled || target.dormant || target.gatedBy.size > 0 || !target.snapshot || target.snapshot.done) {
          continue;
        }
        const ev = q.items.shift()!;
        progressed = true;
        try {
          const res = stepMachine(target.wasm, target.snapshot, ev, target.hostOptions);
          target.snapshot = res.snapshot;
          target.ptyOutput += res.ptyOutput;
          this.routeEmits(target.name, res.emits);
        } catch (err) {
          this.handleNodeCrash(target.name, err);
          if (this.halted) return;
        }
      }
      if (!progressed) break;
    }
  }

  summary(): FlowRunResult {
    const nodesOut: FlowRunResult["nodes"] = {};
    for (const [name, rt] of this.nodes) {
      nodesOut[name] = {
        state: rt.snapshot?.state ?? null,
        done: rt.snapshot?.done ?? false,
        cancelled: rt.cancelled,
        dormant: rt.dormant,
        gated: rt.gatedBy.size > 0,
        output: rt.snapshot?.output,
        rootVars: rt.snapshot?.rootVars ?? {},
        ptyOutput: rt.ptyOutput,
        restarts: rt.restarts,
      };
    }
    const placementsOut: Record<string, { target: "cpu" | "pool" | "gpu"; index: number }> = {};
    for (const [k, pl] of this.nodePlacements) {
      placementsOut[k] = { target: pl.target, index: pl.deviceOrWorkers };
    }
    return {
      flowName: this.flow.name,
      ...(this.halted ? { halted: true } : {}),
      ...(this.draining ? { draining: true } : {}),
      ...(this.supervisionLog.length > 0 ? { supervisionLog: this.supervisionLog } : {}),
      nodes: nodesOut,
      trace: this.trace,
      droppedPackets: this.queues.reduce((sum, q) => sum + q.dropped, 0),
      ...(this.zeroCopyTransfers > 0 ? { zeroCopyTransfers: this.zeroCopyTransfers } : {}),
      ...(Object.keys(placementsOut).length > 0 ? { placements: placementsOut } : {}),
      mermaid: flowToMermaid(this.flow),
    };
  }
}
