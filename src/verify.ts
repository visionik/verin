import type { Expr } from "./ast.ts";
import type { CapabilityManifest, CheckedProgram } from "./checker.ts";
import { getSimdMaskInfo, getSimdTypeInfo, getSimdVectorInfo, resolveBitwiseMethodCall } from "./simd.ts";
import { formalTarget, isInternalCompilerVar, lowerTargetMatchesInProgram, lowerTargetMatchesInStates } from "./target.ts";
import {
  initMachine,
  InvariantViolationError,
  readManifest,
  stepMachine,
  type HostOptions,
  type Snapshot,
  type StepEvent,
} from "./host.ts";

export interface CounterexampleStep {
  from: string;
  event: string;
  args: unknown[];
  to?: string;
}

export interface VerifyOptions {
  maxDepth?: number;
  maxStates?: number;
  inputs?: Record<string, unknown>;
  hostOptions?: HostOptions;
  eventDomains?: Record<string, unknown[][]>;
}

export interface VerifyResult {
  ok: boolean;
  statesExplored: number;
  transitionsExplored: number;
  terminalStates: string[];
  exhaustive: boolean;
  /** Assume-guarantee host function contracts used during verification (empty/omitted for closed-world proofs). */
  assumptions?: string[];
  violation?: {
    kind: "safety" | "liveness_terminal" | "liveness_cycle" | "runtime_error";
    message: string;
    counterexample: CounterexampleStep[];
  };
}

interface GraphNode {
  key: string;
  snapshot: Snapshot;
  depth: number;
  eventuallySatisfied: boolean;
  path: CounterexampleStep[];
  outgoing: Array<{ event: string; args: unknown[]; toKey: string }>;
}

function isTransientDeadScxmlVar(name: string, iqEmpty: boolean): boolean {
  if (name === "__tless_tr" || name.startsWith("__scxml_done_")) return true;
  if (
    iqEmpty &&
    (name === "__scxml_iq" ||
      name === "__scxml_iq_head" ||
      name === "__scxml_iq_tail" ||
      name.startsWith("__scxml_iq_a"))
  ) {
    return true;
  }
  return false;
}

function canonicalKey(snap: Snapshot): string {
  const rv = snap.rootVars;
  const hasScxmlTransient =
    Object.prototype.hasOwnProperty.call(rv, "__scxml_iq") ||
    Object.prototype.hasOwnProperty.call(rv, "__tless_tr") ||
    Object.keys(rv).some((k) => k.startsWith("__scxml_done_"));
  let normRoot: Record<string, unknown> = rv;
  if (hasScxmlTransient) {
    // Sound bisimulation quotient: when the SCXML internal queue is drained (head === tail),
    // stale ring-buffer slots and head/tail offsets are unobservable by any future macrostep.
    // State-bearing internals (__shist_*, __dhist_*, __scxml_booted, __prev__, __par_*) are strictly preserved.
    const iqEmpty = rv.__scxml_iq_head === rv.__scxml_iq_tail;
    normRoot = {};
    for (const [k, v] of Object.entries(rv)) {
      if (!isTransientDeadScxmlVar(k, iqEmpty)) normRoot[k] = v;
    }
  }
  return JSON.stringify({
    s: snap.state,
    a: snap.stateArgs,
    r: normRoot,
    v: snap.stateVars,
    p: snap.postponed,
    d: snap.done,
  });
}

const NUMERIC_PARAM_TYPES = new Set([
  "int", "num", "float", "f32", "f64", "i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64",
]);

function buildTypedEventDomain(
  params?: Array<{ name: string; typeName?: string }>,
  bitsets?: CapabilityManifest["bitsets"],
): unknown[][] {
  if (!params || params.length === 0) return [[]];
  const hasAnyTyped = params.some((p) => Boolean(p.typeName));
  if (!hasAnyTyped) {
    return [params.map((_, i) => `v${i + 1}`)];
  }
  const bitsetByName = new Map((bitsets ?? []).map((b) => [b.name, b]));
  const perParam: unknown[][] = params.map((p, idx) => {
    const rawTn = (p.typeName ?? "").trim();
    const bs = bitsetByName.get(rawTn);
    if (bs) {
      const vals = [0];
      if (bs.flags.length > 0) vals.push(bs.flags[0].mask);
      if (bs.allMask !== 0 && !vals.includes(bs.allMask)) vals.push(bs.allMask);
      return vals;
    }
    const tn = rawTn.toLowerCase();
    if (NUMERIC_PARAM_TYPES.has(tn)) {
      return [0, 1, -1, 1000];
    }
    if (tn === "bool" || tn === "boolean") {
      return [false, true];
    }
    return [`v${idx + 1}`];
  });
  const totalProduct = perParam.reduce((acc, v) => acc * v.length, 1);
  if (totalProduct <= 9) {
    let combos: unknown[][] = [[]];
    for (const vals of perParam) {
      const next: unknown[][] = [];
      for (const prefix of combos) {
        for (const v of vals) next.push([...prefix, v]);
      }
      combos = next;
    }
    return combos;
  }
  // Boundary-preserving probe set (<= 12 combos) so no parameter's negative/large values are starved.
  const seen = new Set<string>();
  const out: unknown[][] = [];
  const pushUnique = (tuple: unknown[]) => {
    if (out.length >= 12) return;
    const key = JSON.stringify(tuple);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(tuple);
    }
  };
  const baseZero = perParam.map((vals) => vals[0]);
  const basePos = perParam.map((vals) => vals[Math.min(1, vals.length - 1)]);
  pushUnique(baseZero);
  pushUnique(basePos);
  for (let i = 0; i < perParam.length; i++) {
    for (const v of perParam[i]) {
      const probePos = basePos.slice();
      probePos[i] = v;
      pushUnique(probePos);
      const probeZero = baseZero.slice();
      probeZero[i] = v;
      pushUnique(probeZero);
    }
  }
  return out;
}

/**
 * Format a `VerifyResult` into a crisp, human- and agent-readable explanation with a step-by-step
 * counterexample walkthrough and repair guidance.
 */
export function formatVerifyExplanation(res: VerifyResult): string {
  if (res.ok) {
    const scope = res.exhaustive ? "exhaustive" : "bounded";
    const terms = res.terminalStates.length > 0 ? res.terminalStates.join(", ") : "(none)";
    const extra = res.assumptions && res.assumptions.length > 0
      ? [`Host assumptions (runtime-checked): ${res.assumptions.join("; ")}`]
      : [];
    return [
      `VERIFIED (${scope}): 0 violations across ${res.statesExplored} states and ${res.transitionsExplored} transitions.`,
      `Terminal states reached: ${terms}`,
      ...extra,
    ].join("\n") + "\n";
  }
  const v = res.violation;
  const kindLabel: Record<string, string> = {
    safety: "SAFETY INVARIANT VIOLATION",
    liveness_terminal: "LIVENESS VIOLATION (TERMINAL STATE)",
    liveness_cycle: "LIVENESS VIOLATION (LIVELOCK CYCLE)",
    runtime_error: "RUNTIME ERROR",
  };
  const lines = [
    `FAILED: ${kindLabel[v?.kind ?? ""] ?? "VERIFICATION FAILURE"}`,
    `Reason: ${v?.message ?? "unknown failure"}`,
    `Explored: ${res.statesExplored} states, ${res.transitionsExplored} transitions`,
  ];
  const trace = v?.counterexample ?? [];
  if (trace.length > 0) {
    lines.push("Counterexample trace:");
    trace.forEach((step, idx) => {
      const argStr = step.args && step.args.length > 0 ? `(${step.args.map((a) => JSON.stringify(a)).join(", ")})` : "()";
      const arrow = step.to ? ` --> ${step.to}` : " --> [VIOLATION]";
      lines.push(`  ${idx + 1}. ${step.from} --[${step.event}${argStr}]${arrow}`);
    });
  }
  if (v?.kind === "safety") {
    lines.push("Repair hint: Tighten the event guard (`when ...`) or state action so the invariant holds after every transition.");
  } else if (v?.kind === "liveness_cycle") {
    lines.push("Repair hint: Add a timeout (`after ... -> ...`), retry bound, or progress condition to break the cycle.");
  } else if (v?.kind === "liveness_terminal") {
    lines.push("Repair hint: Ensure all reachable final states satisfy `eventually` or update the `eventually` property.");
  }
  return lines.join("\n") + "\n";
}

export function verifyWasm(wasmBytes: Uint8Array, options: VerifyOptions = {}): VerifyResult {
  const maxDepth = options.maxDepth ?? 12;
  const maxStates = options.maxStates ?? 1500;
  const manifest = readManifest(wasmBytes);
  const checkLiveness = (manifest.eventuallyCount ?? 0) > 0;

  let initRes;
  try {
    initRes = initMachine(wasmBytes, options.inputs ?? {}, options.hostOptions ?? {});
  } catch (err: any) {
    return {
      ok: false,
      statesExplored: 1,
      transitionsExplored: 0,
      terminalStates: [],
      exhaustive: false,
      violation: {
        kind: err instanceof InvariantViolationError ? "safety" : "runtime_error",
        message: err?.message ?? String(err),
        counterexample: [],
      },
    };
  }

  // Build symbolic assume-guarantee return domains for declared `host fn`s when not mocked explicitly by caller
  const hostFnMeta = manifest.hostFns ?? [];
  const hostAssumptions: string[] = [];
  const symbolicHostBranches: Array<Record<string, unknown>> = [];
  if (hostFnMeta.length > 0 && !options.hostOptions?.hostFns) {
    const perFnVals: Array<{ name: string; vals: unknown[] }> = hostFnMeta.map((hf) => {
      if (hf.enumVariants && hf.enumVariants.length > 0) {
        hostAssumptions.push(`${hf.name}: enum(${hf.enumVariants.join(",")})`);
        return { name: hf.name, vals: hf.enumVariants };
      }
      const rt = (hf.returnType ?? "").trim().toLowerCase();
      if (rt === "bool" || rt === "boolean") {
        hostAssumptions.push(`${hf.name}: bool`);
        return { name: hf.name, vals: [false, true] };
      }
      if (hf.bounds && (hf.bounds.min !== undefined || hf.bounds.max !== undefined)) {
        const lo = hf.bounds.min ?? -1;
        const hi = hf.bounds.max ?? Math.max(lo + 1, 1);
        const vals: number[] = [];
        const add = (n: number) => { if (!vals.includes(n)) vals.push(n); };
        add(lo);
        if (lo < 0 && hi >= 0) add(0);
        if (lo < 1 && hi >= 1) add(1);
        add(hi);
        hostAssumptions.push(`${hf.name}: [${lo}..${hi}] (ensures enforced at runtime)`);
        return { name: hf.name, vals };
      }
      if (NUMERIC_PARAM_TYPES.has(rt)) {
        hostAssumptions.push(`${hf.name}: ${hf.returnType} (symbolic)`);
        return { name: hf.name, vals: [-1, 0, 1] };
      }
      hostAssumptions.push(`${hf.name}: ${hf.returnType || "any"} (symbolic)`);
      return { name: hf.name, vals: ["hostVal"] };
    });
    let combos: Array<Record<string, unknown>> = [{}];
    for (const pf of perFnVals) {
      const next: Array<Record<string, unknown>> = [];
      for (const base of combos) {
        for (const v of pf.vals) {
          if (next.length >= 12) break;
          next.push({ ...base, [pf.name]: v });
        }
      }
      combos = next;
    }
    symbolicHostBranches.push(...combos);
  }

  const rootKey = canonicalKey(initRes.snapshot);
  const rootNode: GraphNode = {
    key: rootKey,
    snapshot: initRes.snapshot,
    depth: 0,
    eventuallySatisfied: initRes.eventuallySatisfied,
    path: [],
    outgoing: [],
  };

  const nodes = new Map<string, GraphNode>([[rootKey, rootNode]]);
  const queue: GraphNode[] = [rootNode];
  const terminalStates = new Set<string>();
  let transitionsExplored = 0;
  let truncated = false;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.snapshot.done) {
      terminalStates.add(cur.snapshot.state);
      if (checkLiveness && !cur.eventuallySatisfied) {
        return {
          ok: false,
          statesExplored: nodes.size,
          transitionsExplored,
          terminalStates: Array.from(terminalStates),
          exhaustive: false,
          violation: {
            kind: "liveness_terminal",
            message: `Liveness ('eventually') violated in terminal state '${cur.snapshot.state}'`,
            counterexample: cur.path,
          },
        };
      }
      continue;
    }

    if (cur.depth >= maxDepth) {
      truncated = true;
      continue;
    }

    const candidates: StepEvent[] = [];
    const waiting = cur.snapshot.waiting;
    for (const tm of waiting?.timers ?? []) {
      candidates.push({ name: tm.id, args: [] });
    }
    const stateMeta = manifest.states.find((s) => s.name === cur.snapshot.state);
    for (const evName of waiting?.events ?? []) {
      if (evName === "*") continue;
      const domain = options.eventDomains?.[evName];
      if (domain && domain.length > 0) {
        for (const args of domain) candidates.push({ name: evName, args });
      } else {
        const typedDomain = buildTypedEventDomain(stateMeta?.eventParams?.[evName], manifest.bitsets);
        for (const args of typedDomain) candidates.push({ name: evName, args });
      }
    }

    for (const ev of candidates) {
      const branchCount = symbolicHostBranches.length > 0 ? symbolicHostBranches.length : 1;
      for (let bi = 0; bi < branchCount; bi++) {
        let hostInvoked = false;
        let stepHostOpts: HostOptions = options.hostOptions ?? {};
        if (symbolicHostBranches.length > 0) {
          const branchVals = symbolicHostBranches[bi]!;
          const mockFns: Record<string, (...args: any[]) => unknown> = {};
          for (const [k, v] of Object.entries(branchVals)) {
            mockFns[k] = () => {
              hostInvoked = true;
              return v;
            };
          }
          stepHostOpts = { ...stepHostOpts, hostFns: mockFns };
        }
        const stepTrace: CounterexampleStep = {
          from: cur.snapshot.state,
          event: ev.name,
          args: ev.args ?? [],
        };
        try {
          const nextRes = stepMachine(wasmBytes, cur.snapshot, ev, stepHostOpts);
          if (!nextRes.ok) {
            if (!hostInvoked) break;
            continue;
          }
          transitionsExplored++;
          stepTrace.to = nextRes.snapshot.state;
          const nextKey = canonicalKey(nextRes.snapshot);
          cur.outgoing.push({ event: ev.name, args: ev.args ?? [], toKey: nextKey });

          if (!nodes.has(nextKey)) {
            if (nodes.size >= maxStates) {
              truncated = true;
              if (!hostInvoked) break;
              continue;
            }
            const nextNode: GraphNode = {
              key: nextKey,
              snapshot: nextRes.snapshot,
              depth: cur.depth + 1,
              eventuallySatisfied: nextRes.eventuallySatisfied,
              path: [...cur.path, stepTrace],
              outgoing: [],
            };
            nodes.set(nextKey, nextNode);
            queue.push(nextNode);
          }
          if (!hostInvoked) break;
        } catch (err: any) {
          return {
            ok: false,
            statesExplored: nodes.size,
            transitionsExplored: transitionsExplored + 1,
            terminalStates: Array.from(terminalStates),
            exhaustive: false,
            ...(hostAssumptions.length > 0 ? { assumptions: hostAssumptions } : {}),
            violation: {
              kind: err instanceof InvariantViolationError ? "safety" : "runtime_error",
              message: err?.message ?? String(err),
              counterexample: [...cur.path, stepTrace],
            },
          };
        }
      }
    }
  }

  // Liveness cycle detection (livelock check): any reachable cycle where NO state satisfies `eventually`!
  if (checkLiveness) {
    const cycleViolation = findViolatingCycle(nodes);
    if (cycleViolation) {
      return {
        ok: false,
        statesExplored: nodes.size,
        transitionsExplored,
        terminalStates: Array.from(terminalStates),
        exhaustive: !truncated,
        violation: {
          kind: "liveness_cycle",
          message: `Livelock cycle detected: machine can loop forever without satisfying 'eventually'`,
          counterexample: cycleViolation,
        },
      };
    }
  }

  return {
    ok: true,
    statesExplored: nodes.size,
    transitionsExplored,
    terminalStates: Array.from(terminalStates),
    exhaustive: !truncated,
    ...(hostAssumptions.length > 0 ? { assumptions: hostAssumptions } : {}),
  };
}

function findViolatingCycle(nodes: Map<string, GraphNode>): CounterexampleStep[] | null {
  const color = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=on stack, 2=done
  const stack: Array<{ node: GraphNode; via?: CounterexampleStep }> = [];

  const dfs = (node: GraphNode): CounterexampleStep[] | null => {
    if (node.eventuallySatisfied) {
      color.set(node.key, 2);
      return null;
    }
    color.set(node.key, 1);
    for (const edge of node.outgoing) {
      const next = nodes.get(edge.toKey);
      if (!next || next.eventuallySatisfied) continue;
      const c = color.get(next.key) ?? 0;
      const step: CounterexampleStep = {
        from: node.snapshot.state,
        event: edge.event,
        args: edge.args,
        to: next.snapshot.state,
      };
      if (c === 1) {
        // Found a non-eventually cycle! Return prefix path to `next` + cycle edges
        const idx = stack.findIndex((s) => s.node.key === next.key);
        const cycleSteps = stack
          .slice(idx + 1)
          .map((s) => s.via!)
          .concat([step]);
        return [...next.path, ...cycleSteps];
      }
      if (c === 0) {
        stack.push({ node: next, via: step });
        const hit = dfs(next);
        stack.pop();
        if (hit) return hit;
      }
    }
    color.set(node.key, 2);
    return null;
  };

  for (const node of nodes.values()) {
    if ((color.get(node.key) ?? 0) === 0 && !node.eventuallySatisfied) {
      stack.push({ node });
      const hit = dfs(node);
      stack.pop();
      if (hit) return hit;
    }
  }
  return null;
}

// ============================================================================
// SMT-LIB2 (Z3) Exporter
// ============================================================================

export function emitSmtLib(checked: CheckedProgram): string {
  const fTarget = formalTarget();
  const formalProg = lowerTargetMatchesInProgram(checked.program, fTarget);
  checked = { ...checked, program: formalProg, states: lowerTargetMatchesInStates(checked.states, fTarget) };
  const userVars = checked.program.vars.filter((v) => !isInternalCompilerVar(v.name));
  const lines: string[] = [
    "; Auto-generated by Verin SMT-LIB2 backend (for Z3 / CVC5)",
    ...(formalProg.uses.includes("unsafe.wasm")
      ? ["; AUDIT NOTICE: source declares 'use unsafe.wasm'; modeling portable '_' fallback"]
      : []),
    "(set-logic ALL)",
    "",
  ];

  // State enum datatype
  const stateConstructors = checked.states.map((s) => `(${smtIdent(s.name)})`).join(" ");
  lines.push(`(declare-datatypes ((State 0)) ((${stateConstructors})))`);

  // User-declared v0.5 nominal enums, v0.9 payload enums, named bitsets & structs
  for (const en of checked.program.enums ?? []) {
    const ctors = en.variants
      .map((v) => {
        const ctorName = `${smtIdent(en.name)}_${smtIdent(v.name)}`;
        if (v.fields && v.fields.length > 0) {
          const fs = v.fields
            .map((f) => `(${ctorName}_${smtIdent(f.name)} ${smtSortFromTypeName(f.typeName)})`)
            .join(" ");
          return `(${ctorName} ${fs})`;
        }
        return `(${ctorName})`;
      })
      .join(" ");
    lines.push(`(declare-datatypes ((${smtIdent(en.name)} 0)) ((${ctors})))`);
  }
  for (const bs of checked.program.bitsets ?? []) {
    const legend = bs.flags.map((f) => `${f.name}=${f.mask} (bit ${f.bit})`).join(", ");
    lines.push(`; bitset ${bs.name}${bs.backingType ? ` : ${bs.backingType}` : ""}: ${legend}; ALL=${bs.allMask}`);
    lines.push(`(define-sort ${smtIdent(bs.name)} () Int)`);
  }
  const structFieldSorts = new Map<string, Map<string, string>>();
  const smtStructsWithInvs = new Set<string>();
  for (const st of checked.program.structs ?? []) {
    if (st.isPayloadEnumStruct) continue;
    const fm = new Map<string, string>();
    const fields = st.fields.map((f) => {
      const s = smtSortFromTypeName(f.typeName);
      fm.set(f.name, s);
      return `(${smtIdent(st.name)}_${smtIdent(f.name)} ${s})`;
    }).join(" ");
    structFieldSorts.set(st.name, fm);
    lines.push(`(declare-datatypes ((${smtIdent(st.name)} 0)) (((mk_${smtIdent(st.name)} ${fields}))))`);
    if (st.invariants && st.invariants.length > 0) {
      smtStructsWithInvs.add(st.name);
      const invTerms = st.invariants.map((inv) => exprToSmt(inv, structFieldSorts, st.name));
      const invBody = invTerms.length === 1 ? invTerms[0]! : `(and ${invTerms.join(" ")})`;
      lines.push(`(define-fun ${smtIdent(st.name)}_invariant ((self ${smtIdent(st.name)})) Bool ${invBody})`);
    }
  }
  lines.push("");

  // Durable variables (user-declared only)
  lines.push("(declare-const state State)");
  lines.push("(declare-const state_next State)");
  for (const v of userVars) {
    const sort = inferSmtSort(v.init, v.typeName);
    lines.push(`(declare-const ${smtIdent(v.name)} ${sort})`);
    lines.push(`(declare-const ${smtIdent(v.name)}_next ${sort})`);
  }
  lines.push("");

  // Assume-guarantee uninterpreted `host fn` declarations + `ensures` axioms
  for (const hf of checked.program.hostFns ?? []) {
    const pSorts = hf.params.map((p) => smtSortFromTypeName(p.typeName)).join(" ");
    const rSort = smtSortFromTypeName(hf.returnType);
    lines.push(`(declare-fun ${smtIdent(hf.name)} (${pSorts}) ${rSort})`);
    const callTerm =
      hf.params.length > 0
        ? `(${smtIdent(hf.name)} ${hf.params.map((p) => smtIdent(p.name)).join(" ")})`
        : smtIdent(hf.name);
    for (const ens of hf.ensures) {
      const body = exprToSmt(ens, structFieldSorts).replace(/\bresult\b/g, callTerm);
      if (hf.params.length > 0) {
        const binders = hf.params.map((p) => `(${smtIdent(p.name)} ${smtSortFromTypeName(p.typeName)})`).join(" ");
        lines.push(`(assert (forall (${binders}) ${body}))`);
      } else {
        lines.push(`(assert ${body})`);
      }
    }
  }
  if ((checked.program.hostFns?.length ?? 0) > 0) lines.push("");

  // Zero-arg scalar expression views (so invariants/guards referencing `view`s resolve cleanly in Z3)
  let emittedViews = 0;
  for (const vw of checked.program.views) {
    if (vw.params.length === 0 && vw.body.length === 1) {
      const s0 = vw.body[0];
      const vExpr = s0.kind === "expr" ? s0.expr : s0.kind === "return" ? s0.value : undefined;
      if (vExpr && vExpr.kind !== "record" && vExpr.kind !== "list") {
        const sort = inferSmtSort(vExpr, vw.typeName);
        if (sort === "Bool" || sort === "Int" || sort === "String" || sort === "Real") {
          lines.push(`(define-fun ${smtIdent(vw.name)} () ${sort} ${exprToSmtTyped(vExpr, sort, structFieldSorts)})`);
          emittedViews++;
        }
      }
    }
  }
  if (emittedViews > 0) lines.push("");

  // Initial state predicate
  const initClauses = [`(= state ${smtIdent(checked.manifest.initialState)})`];
  for (const v of userVars) {
    const sort = inferSmtSort(v.init, v.typeName);
    initClauses.push(`(= ${smtIdent(v.name)} ${exprToSmtTyped(v.init, sort, structFieldSorts)})`);
  }
  lines.push(`(define-fun init () Bool (and ${initClauses.join(" ")}))`);

  // Safety invariant (`invariant` + `ensure` + struct invariants on durable struct vars)
  const safetyExprs = [...checked.program.invariants, ...checked.program.ensures];
  const smtSafetyTerms: string[] = safetyExprs.map((e) => exprToSmt(e, structFieldSorts));
  for (const v of userVars) {
    const rawT = v.typeName?.replace(/\?$/, "").trim();
    const sName =
      rawT && smtStructsWithInvs.has(rawT)
        ? rawT
        : v.init.kind === "struct_lit" && smtStructsWithInvs.has(v.init.structName)
          ? v.init.structName
          : v.init.kind === "call" &&
              v.init.callee.kind === "ident" &&
              v.init.callee.name.startsWith("__inv_check_") &&
              smtStructsWithInvs.has(v.init.callee.name.slice(12))
            ? v.init.callee.name.slice(12)
            : undefined;
    if (sName) {
      smtSafetyTerms.push(`(${smtIdent(sName)}_invariant ${smtIdent(v.name)})`);
    }
  }
  const safetyBody =
    smtSafetyTerms.length === 0
      ? "true"
      : smtSafetyTerms.length === 1
        ? smtSafetyTerms[0]!
        : `(and ${smtSafetyTerms.join(" ")})`;
  lines.push(`(define-fun safety () Bool ${safetyBody})`);
  lines.push("");

  // Base-case check: does init satisfy safety?
  lines.push("; Check base case: init => safety (unsat means verified!)");
  lines.push("(assert init)");
  lines.push("(assert (not safety))");
  lines.push("(check-sat)");
  return lines.join("\n") + "\n";
}

function smtIdent(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, "_");
}

function smtSortFromTypeName(typeName?: string): string {
  if (!typeName) return "Int";
  const base = typeName.trim().replace(/\?$/, "").replace(/^(soa|aos)\s+/, "");
  const svi = getSimdVectorInfo(base);
  if (svi) return `(Array Int ${smtSortFromTypeName(svi.elem)})`;
  const smi = getSimdMaskInfo(base);
  if (smi) return "(Array Int Bool)";
  if (base === "bool" || base === "boolean") return "Bool";
  if (base === "str" || base === "string") return "String";
  if (base === "u8" || base === "i8") return "(_ BitVec 8)";
  if (base === "u16" || base === "i16") return "(_ BitVec 16)";
  if (base === "u32" || base === "i32") return "(_ BitVec 32)";
  if (base === "u64" || base === "i64") return "(_ BitVec 64)";
  if (base === "f32" || base === "f64" || base === "float") return "Real";
  if (/^[A-Z]/.test(base)) return smtIdent(base);
  return "Int";
}

function inferSmtSort(expr: Expr, typeName?: string): string {
  if (typeName) return smtSortFromTypeName(typeName);
  if (expr.kind === "call" && expr.callee.kind === "ident" && expr.callee.name.startsWith("__inv_check_") && expr.args.length === 1) {
    return inferSmtSort(expr.args[0]!, typeName);
  }
  if (expr.kind === "bool") return "Bool";
  if (expr.kind === "string" || expr.kind === "raw") return "String";
  if (expr.kind === "struct_lit") return smtIdent(expr.structName);
  return "Int";
}

function smtDefaultForSort(sort: string): string {
  if (sort === "Bool") return "false";
  if (sort === "String") return '""';
  if (sort === "Real") return "0.0";
  if (sort.startsWith("(Array Int ")) {
    const inner = sort.slice(11, -1);
    return `((as const ${sort}) ${smtDefaultForSort(inner)})`;
  }
  if (sort.startsWith("(_ BitVec ")) {
    const bits = Number(sort.slice(10, -1));
    return `(_ bv0 ${bits})`;
  }
  return "0";
}

function exprToSmtTyped(expr: Expr, sort: string, structFieldSorts?: Map<string, Map<string, string>>): string {
  if (sort.startsWith("(_ BitVec ") && expr.kind === "int") {
    const bits = Number(sort.slice(10, -1));
    const v = BigInt(Math.trunc(expr.value)) & ((1n << BigInt(bits)) - 1n);
    return `(_ bv${v.toString()} ${bits})`;
  }
  if (expr.kind === "list" || expr.kind === "record" || expr.kind === "null") {
    return smtDefaultForSort(sort);
  }
  const res = exprToSmt(expr, structFieldSorts);
  if (sort !== "Bool" && (res === "true" || res === "false")) {
    return smtDefaultForSort(sort);
  }
  return res;
}

function smtBitAndConst(x: string, mask: number): string {
  const m = mask >>> 0;
  if (m === 0) return "0";
  if ((m & (m - 1)) === 0) {
    return `(* (mod (div ${x} ${m}) 2) ${m})`;
  }
  if (((m + 1) & m) === 0) {
    return `(mod ${x} ${m + 1})`;
  }
  const terms: string[] = [];
  for (let b = 0; b < 31; b++) {
    const bitVal = 1 << b;
    if ((m & bitVal) !== 0) {
      terms.push(`(* (mod (div ${x} ${bitVal}) 2) ${bitVal})`);
    }
  }
  return terms.length === 1 ? terms[0] : `(+ ${terms.join(" ")})`;
}

function smtBitOrConst(x: string, mask: number): string {
  const m = mask >>> 0;
  if (m === 0) return x;
  const adds: string[] = [];
  for (let b = 0; b < 31; b++) {
    const bitVal = 1 << b;
    if ((m & bitVal) !== 0) {
      adds.push(`(ite (= (mod (div ${x} ${bitVal}) 2) 0) ${bitVal} 0)`);
    }
  }
  return `(+ ${x} ${adds.join(" ")})`;
}

function isSingleBitBand(expr: Expr): { x: Expr; bitVal: number } | null {
  if (
    expr.kind === "call" &&
    expr.callee.kind === "prop" &&
    expr.callee.object.kind === "ident" &&
    expr.callee.object.name === "math" &&
    expr.callee.prop === "band" &&
    expr.args.length === 2 &&
    expr.args[1].kind === "int"
  ) {
    const m = Math.trunc(expr.args[1].value);
    if (m > 0 && (m & (m - 1)) === 0) return { x: expr.args[0], bitVal: m };
  }
  return null;
}

function exprToSmt(expr: Expr, structFieldSorts?: Map<string, Map<string, string>>, selfStructName?: string): string {
  switch (expr.kind) {
    case "int":
    case "float":
      return expr.value < 0 ? `(- ${Math.abs(expr.value)})` : String(expr.value);
    case "bool":
      return expr.value ? "true" : "false";
    case "string":
      return `"${expr.parts.map((p) => (p.kind === "text" ? p.value : "")).join("").replace(/"/g, '""')}"`;
    case "ident":
      return smtIdent(expr.name);
    case "prop":
      if (expr.object.kind === "ident" && /^[A-Z]/.test(expr.object.name)) {
        return `${smtIdent(expr.object.name)}_${smtIdent(expr.prop)}`;
      }
      if (selfStructName && expr.object.kind === "ident" && expr.object.name === "self") {
        return `(${smtIdent(selfStructName)}_${smtIdent(expr.prop)} self)`;
      }
      return `(${smtIdent(expr.prop)} ${exprToSmt(expr.object, structFieldSorts, selfStructName)})`;
    case "struct_lit": {
      if (expr.payloadVariant) {
        const ctor = `${smtIdent(expr.structName)}_${smtIdent(expr.payloadVariant)}`;
        const pArgs = expr.entries
          .filter((e) => e.key !== "__tag")
          .map((e) => exprToSmt(e.value, structFieldSorts, selfStructName));
        return pArgs.length > 0 ? `(${ctor} ${pArgs.join(" ")})` : ctor;
      }
      const fm = structFieldSorts?.get(expr.structName);
      const entryMap = new Map(expr.entries.map((e) => [e.key, e.value]));
      if (fm && fm.size > 0) {
        const args = Array.from(fm.entries()).map(([k, fs]) => {
          const val = entryMap.get(k);
          return val ? exprToSmtTyped(val, fs, structFieldSorts) : smtDefaultForSort(fs);
        });
        return `(mk_${smtIdent(expr.structName)} ${args.join(" ")})`;
      }
      const args = expr.entries.map((e) => {
        const fs = fm?.get(e.key);
        return fs ? exprToSmtTyped(e.value, fs, structFieldSorts) : exprToSmt(e.value, structFieldSorts, selfStructName);
      });
      return `(mk_${smtIdent(expr.structName)} ${args.join(" ")})`;
    }
    case "unary":
      return expr.op === "!" ? `(not ${exprToSmt(expr.expr, structFieldSorts, selfStructName)})` : `(- ${exprToSmt(expr.expr, structFieldSorts, selfStructName)})`;
    case "ternary":
      return `(ite ${exprToSmt(expr.cond, structFieldSorts, selfStructName)} ${exprToSmt(expr.thenExpr, structFieldSorts, selfStructName)} ${exprToSmt(expr.elseExpr, structFieldSorts, selfStructName)})`;
    case "quantifier": {
      const iv = smtIdent(expr.iterVar);
      const qKw = expr.op === "forall" ? "forall" : "exists";
      const body = exprToSmt(expr.body, structFieldSorts);
      if (expr.domain.kind === "range") {
        const lo = exprToSmt(expr.domain.start, structFieldSorts);
        const hi = exprToSmt(expr.domain.end, structFieldSorts);
        const hiOp = expr.domain.inclusive ? "<=" : "<";
        const bounds = `(and (<= ${lo} ${iv}) (${hiOp} ${iv} ${hi}))`;
        return expr.op === "forall"
          ? `(${qKw} ((${iv} Int)) (=> ${bounds} ${body}))`
          : `(${qKw} ((${iv} Int)) (and ${bounds} ${body}))`;
      }
      return `(${qKw} ((${iv} Int)) ${body})`;
    }
    case "index":
      return `(select ${exprToSmt(expr.object, structFieldSorts)} ${exprToSmt(expr.index, structFieldSorts)})`;
    case "binary": {
      // Crisp LIA single-bit test: `math.band(x, 2^b) != 0` -> `(= (mod (div x 2^b) 2) 1)`
      if ((expr.op === "!=" || expr.op === "==") && expr.right.kind === "int" && expr.right.value === 0) {
        const sb = isSingleBitBand(expr.left);
        if (sb) {
          return `(= (mod (div ${exprToSmt(sb.x)} ${sb.bitVal}) 2) ${expr.op === "!=" ? 1 : 0})`;
        }
      }
      const map: Record<string, string> = {
        "==": "=",
        "&&": "and",
        "||": "or",
        "+": "+",
        "-": "-",
        "*": "*",
        "<": "<",
        "<=": "<=",
        ">": ">",
        ">=": ">=",
      };
      if (expr.op === "!=") return `(not (= ${exprToSmt(expr.left, structFieldSorts, selfStructName)} ${exprToSmt(expr.right, structFieldSorts, selfStructName)}))`;
      const op = map[expr.op] ?? expr.op;
      return `(${op} ${exprToSmt(expr.left, structFieldSorts, selfStructName)} ${exprToSmt(expr.right, structFieldSorts, selfStructName)})`;
    }
    case "call":
      if (
        expr.callee.kind === "ident" &&
        expr.callee.name.startsWith("__inv_check_") &&
        expr.args.length === 1
      ) {
        return exprToSmt(expr.args[0]!, structFieldSorts, selfStructName);
      }
      if (
        expr.callee.kind === "ident" &&
        (expr.callee.name === "inState" || expr.callee.name === "in_state") &&
        expr.args[0]?.kind === "ident"
      ) {
        return `(= state ${smtIdent(expr.args[0].name)})`;
      }
      if (
        expr.callee.kind === "prop" &&
        expr.callee.object.kind === "ident" &&
        expr.callee.object.name === "math" &&
        expr.args.length === 2
      ) {
        const a = exprToSmt(expr.args[0]);
        const b = expr.args[1];
        if (expr.callee.prop === "band" && b.kind === "int") {
          return smtBitAndConst(a, Math.trunc(b.value));
        }
        if (expr.callee.prop === "bor" && b.kind === "int") {
          return smtBitOrConst(a, Math.trunc(b.value));
        }
      }
      if (expr.callee.kind === "prop" && expr.callee.prop === "popcnt" && expr.args.length === 0) {
        const a = exprToSmt(expr.callee.object);
        const bits: string[] = [];
        for (let b = 0; b < 31; b++) bits.push(`(mod (div ${a} ${1 << b}) 2)`);
        return `(+ ${bits.join(" ")})`;
      }
      if (expr.callee.kind === "ident") {
        const sti = getSimdTypeInfo(expr.callee.name);
        if (sti) {
          const elemSort = sti.kind === "mask" ? "Bool" : smtSortFromTypeName(sti.elem);
          const arrSort = `(Array Int ${elemSort})`;
          let acc = `((as const ${arrSort}) ${smtDefaultForSort(elemSort)})`;
          for (let i = 0; i < expr.args.length; i++) {
            acc = `(store ${acc} ${i} ${exprToSmtTyped(expr.args[i]!, elemSort, structFieldSorts)})`;
          }
          return acc;
        }
      }
      if (expr.callee.kind === "prop") {
        const p = expr.callee.prop;
        const obj = expr.callee.object;
        if (obj.kind === "ident") {
          const sti = getSimdTypeInfo(obj.name);
          if (sti) {
            const elemSort = sti.kind === "mask" ? "Bool" : smtSortFromTypeName(sti.elem);
            const arrSort = `(Array Int ${elemSort})`;
            if (p === "zero") return `((as const ${arrSort}) ${smtDefaultForSort(elemSort)})`;
            if (p === "splat" && expr.args.length === 1) {
              return `((as const ${arrSort}) ${exprToSmtTyped(expr.args[0]!, elemSort, structFieldSorts)})`;
            }
          }
        }
        if (p === "any" && expr.args.length === 0) {
          const m = exprToSmt(obj, structFieldSorts);
          return `(exists ((_i Int)) (and (<= 0 _i) (select ${m} _i)))`;
        }
        if (p === "all" && expr.args.length === 0) {
          const m = exprToSmt(obj, structFieldSorts);
          return `(forall ((_i Int)) (=> (<= 0 _i) (select ${m} _i)))`;
        }
        if (p === "none" && expr.args.length === 0) {
          const m = exprToSmt(obj, structFieldSorts);
          return `(not (exists ((_i Int)) (and (<= 0 _i) (select ${m} _i))))`;
        }
        if (p === "with" && expr.args.length === 2) {
          return `(store ${exprToSmt(obj, structFieldSorts)} ${exprToSmt(expr.args[0]!, structFieldSorts)} ${exprToSmt(expr.args[1]!, structFieldSorts)})`;
        }
      }
      {
        const bw = resolveBitwiseMethodCall(expr);
        if (bw) {
          const a = exprToSmt(bw.receiver, structFieldSorts);
          const b = bw.arg;
          if (bw.op === "and" && b?.kind === "int") return smtBitAndConst(a, Math.trunc(b.value));
          if (bw.op === "or" && b?.kind === "int") return smtBitOrConst(a, Math.trunc(b.value));
          if (bw.op === "shl" && b?.kind === "int") return `(mod (* ${a} ${2 ** (Math.trunc(b.value) & 31)}) 4294967296)`;
          if (bw.op === "shr" && b?.kind === "int") return `(div ${a} ${2 ** (Math.trunc(b.value) & 31)})`;
          if (bw.op === "shr.u" && b?.kind === "int") return `(div (mod ${a} 4294967296) ${2 ** (Math.trunc(b.value) & 31)})`;
          if (bw.op === "not") return `(- 4294967295 (mod ${a} 4294967296))`;
          if (b) {
            const bs = exprToSmt(b, structFieldSorts);
            if (bw.op === "and") return `(bv2int (bvand ((_ int2bv 32) ${a}) ((_ int2bv 32) ${bs})))`;
            if (bw.op === "or") return `(bv2int (bvor ((_ int2bv 32) ${a}) ((_ int2bv 32) ${bs})))`;
            if (bw.op === "xor") return `(bv2int (bvxor ((_ int2bv 32) ${a}) ((_ int2bv 32) ${bs})))`;
            if (bw.op === "and.not") return `(bv2int (bvand ((_ int2bv 32) ${a}) (bvnot ((_ int2bv 32) ${bs}))))`;
            if (bw.op === "shl") return `(bv2int (bvshl ((_ int2bv 32) ${a}) (bvand ((_ int2bv 32) ${bs}) (_ bv31 32))))`;
            if (bw.op === "shr") return `(bv2int (bvashr ((_ int2bv 32) ${a}) (bvand ((_ int2bv 32) ${bs}) (_ bv31 32))))`;
            if (bw.op === "shr.u") return `(bv2int (bvlshr ((_ int2bv 32) ${a}) (bvand ((_ int2bv 32) ${bs}) (_ bv31 32))))`;
          }
        }
      }
      return "true";
    default:
      return "true";
  }
}
