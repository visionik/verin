import type { Expr, MatchPattern, Stmt } from "./ast.ts";
import type { CheckedProgram } from "./checker.ts";
import { formalTarget, isInternalCompilerVar, lowerTargetMatchesInProgram, lowerTargetMatchesInStates } from "./target.ts";
import { getSimdMaskInfo, getSimdTypeInfo, getSimdVectorInfo, resolveBitwiseMethodCall } from "./simd.ts";

function leanDefaultForType(ty: string): string {
  if (ty === "Bool") return "false";
  if (ty === "String") return '""';
  if (ty === "Float") return "0.0";
  if (ty === "ByteArray") return "ByteArray.empty";
  if (ty.startsWith("Fin ")) {
    const arrow = ty.indexOf(" -> ");
    const elemTy = arrow >= 0 ? ty.slice(arrow + 4) : "Int";
    return `(fun _ => ${leanDefaultForType(elemTy)})`;
  }
  if (ty.startsWith("Array ")) return "#[]";
  if (ty.startsWith("Option ")) return "none";
  return "0";
}

function isStringTypedExpr(expr: Expr, stringVars?: Set<string>): boolean {
  if (expr.kind === "string" || expr.kind === "raw") return true;
  if (expr.kind === "ident" && stringVars?.has(expr.name)) return true;
  if (expr.kind === "binary" && expr.op === "+") {
    return isStringTypedExpr(expr.left, stringVars) || isStringTypedExpr(expr.right, stringVars);
  }
  return false;
}

// ============================================================================
// Rung 4a: 1:1 Lean 4 Exporter (`--emit-lean`)
// ============================================================================

export function emitLean4(checked: CheckedProgram, moduleName = "VerinModel"): string {
  const fTarget = formalTarget();
  const formalProg = lowerTargetMatchesInProgram(checked.program, fTarget);
  checked = { ...checked, program: formalProg, states: lowerTargetMatchesInStates(checked.states, fTarget) };
  const ns = sanitizeIdent(moduleName);
  const userVars = checked.program.vars.filter((v) => !isInternalCompilerVar(v.name));
  const ctxFieldSet = new Set(userVars.map((v) => v.name));
  const ctxFieldTypes = new Map<string, string>(
    userVars.map((v) => [v.name, inferLeanType(v.init, v.typeName)]),
  );
  const stringVars = new Set(
    userVars
      .filter((v) => inferLeanType(v.init, v.typeName) === "String")
      .map((v) => v.name),
  );
  const lines: string[] = [
    `/- Auto-generated 1:1 Lean 4 verification model from Verin -/`,
    ...(formalProg.uses.includes("unsafe.wasm")
      ? [`/- AUDIT NOTICE: source declares 'use unsafe.wasm'; modeling portable '_' fallback -/`]
      : []),
    `namespace ${ns}`,
    "",
  ];

  // 0. User-declared nominal enums, named bitsets & structs (v0.5 / v0.9 payload enums)
  for (const en of checked.program.enums ?? []) {
    lines.push(`inductive ${leanIdent(en.name)} where`);
    for (const v of en.variants) {
      if (v.fields && v.fields.length > 0) {
        const fSig = v.fields.map((f) => `(${leanIdent(f.name)} : ${leanTypeFromName(f.typeName)})`).join(" ");
        lines.push(`  | ${leanIdent(v.name)} ${fSig}`);
      } else {
        lines.push(`  | ${leanIdent(v.name)}`);
      }
    }
    lines.push("  deriving Repr, DecidableEq");
    lines.push("");
  }
  for (const bs of checked.program.bitsets ?? []) {
    const legend = bs.flags.map((f) => `${f.name}=${f.mask} (bit ${f.bit})`).join(", ");
    lines.push(`/- bitset ${bs.name}${bs.backingType ? ` : ${bs.backingType}` : ""}: ${legend}; ALL=${bs.allMask} -/`);
    lines.push(`abbrev ${leanIdent(bs.name)} := Int`);
    lines.push("");
  }
  const structsWithInvs = new Set<string>();
  for (const st of checked.program.structs ?? []) {
    if (st.isPayloadEnumStruct) continue;
    lines.push(`structure ${leanIdent(st.name)} where`);
    for (const f of st.fields) {
      const ty = leanTypeFromName(f.typeName);
      const def = f.defaultExpr ? ` := ${exprToLean(f.defaultExpr, false, undefined, stringVars)}` : "";
      lines.push(`  ${leanIdent(f.name)} : ${ty}${def}`);
    }
    lines.push("  deriving Repr, DecidableEq");
    lines.push("");
    if (st.invariants && st.invariants.length > 0) {
      structsWithInvs.add(st.name);
      const selfEnv = new Map<string, string>([["self", "self"]]);
      const invProp = st.invariants.map((inv) => exprToLeanProp(inv, undefined, stringVars, selfEnv)).join(" ∧ ");
      lines.push(`def ${leanIdent(st.name)}_invariant (self : ${leanIdent(st.name)}) : Prop :=`);
      lines.push(`  ${invProp}`);
      lines.push("");
    }
  }

  // 1. State inductive
  lines.push("inductive State where");
  for (const st of checked.states) {
    lines.push(`  | ${leanIdent(st.name)}`);
  }
  lines.push("  deriving Repr, DecidableEq");
  lines.push("");

  // 2. Event inductive (deduplicated after sanitization)
  const rawEvents = Array.from(checked.eventIds.keys()).filter((e) => e !== "*");
  const seenEventCtors = new Set<string>();
  const eventCtorMap = new Map<string, string>();
  for (const ev of rawEvents) {
    let ctor = leanIdent(ev);
    let suffix = 2;
    while (seenEventCtors.has(ctor)) {
      ctor = `${leanIdent(ev)}_${suffix++}`;
    }
    seenEventCtors.add(ctor);
    eventCtorMap.set(ev, ctor);
  }
  lines.push("inductive Event where");
  if (rawEvents.length === 0) {
    lines.push("  | tick");
  } else {
    for (const ev of rawEvents) lines.push(`  | ${eventCtorMap.get(ev)!}`);
  }
  lines.push("  deriving Repr, DecidableEq");
  lines.push("");

  // 3. Durable Context structure (user-declared durable vars only, with type-safe defaults)
  lines.push("structure Context where");
  if (userVars.length === 0) {
    lines.push("  unit : Unit := ()");
  } else {
    for (const v of userVars) {
      const ty = inferLeanType(v.init, v.typeName);
      const rawInit =
        v.init.kind === "call" &&
        v.init.callee.kind === "ident" &&
        v.init.callee.name.startsWith("__inv_check_") &&
        v.init.args.length === 1
          ? v.init.args[0]!
          : v.init;
      const initStr =
        rawInit.kind === "int" || rawInit.kind === "float" || rawInit.kind === "bool" || rawInit.kind === "string" || rawInit.kind === "struct_lit"
          ? exprToLean(rawInit, false, undefined, stringVars)
          : leanDefaultForType(ty);
      lines.push(`  ${leanIdent(v.name)} : ${ty} := ${initStr}`);
    }
  }
  lines.push("  deriving Repr, DecidableEq");
  lines.push("");

  // 4. MachineState + initState
  lines.push("structure MachineState where");
  lines.push("  state : State");
  lines.push("  ctx : Context");
  lines.push("  deriving Repr, DecidableEq");
  lines.push("");

  lines.push("def initState : MachineState :=");
  lines.push(`  { state := State.${leanIdent(checked.manifest.initialState)}, ctx := {} }`);
  lines.push("");

  // Assume-guarantee `host fn` axioms + postcondition hypotheses
  for (const hf of checked.program.hostFns ?? []) {
    const pTypes = hf.params.map((p) => leanTypeFromName(p.typeName));
    const rType = leanTypeFromName(hf.returnType);
    const sig = pTypes.length > 0 ? `${pTypes.join(" -> ")} -> ${rType}` : rType;
    lines.push(`axiom ${leanIdent(hf.name)} : ${sig}`);
    const paramEnv = new Map<string, string>();
    for (const p of hf.params) paramEnv.set(p.name, leanIdent(p.name));
    const callStr =
      hf.params.length > 0
        ? `(${leanIdent(hf.name)} ${hf.params.map((p) => leanIdent(p.name)).join(" ")})`
        : leanIdent(hf.name);
    paramEnv.set("result", callStr);
    hf.ensures.forEach((ens, idx) => {
      const prop = exprToLeanProp(ens, undefined, stringVars, paramEnv);
      const quant =
        hf.params.length > 0
          ? `∀ ${hf.params.map((p) => `(${leanIdent(p.name)} : ${leanTypeFromName(p.typeName)})`).join(" ")}, `
          : "";
      lines.push(`axiom ${leanIdent(hf.name)}_ensures_${idx + 1} : ${quant}${prop}`);
    });
  }
  if ((checked.program.hostFns?.length ?? 0) > 0) lines.push("");

  // Zero-arg scalar expression views (so invariants/guards referencing `view`s resolve cleanly in Lean 4)
  const viewNames = new Set<string>();
  for (const vw of checked.program.views) {
    if (vw.params.length === 0 && vw.body.length === 1) {
      const s0 = vw.body[0];
      const vExpr = s0.kind === "expr" ? s0.expr : s0.kind === "return" ? s0.value : undefined;
      if (vExpr && vExpr.kind !== "record" && vExpr.kind !== "list") {
        const ty = inferLeanType(vExpr, vw.typeName);
        lines.push(`def ${leanIdent(vw.name)} (ms : MachineState) : ${ty} :=`);
        lines.push(`  ${exprToLean(vExpr, true, viewNames, stringVars)}`);
        lines.push("");
        viewNames.add(vw.name);
      }
    }
  }

  const handlerParamEnv = (h: { params: string[]; paramTypes?: Array<string | undefined> }): Map<string, string> => {
    const m = new Map<string, string>();
    for (let i = 0; i < h.params.length; i++) {
      const pName = h.params[i];
      if (ctxFieldSet.has(pName)) continue;
      const ty = leanTypeFromName(h.paramTypes?.[i]);
      m.set(pName, leanDefaultForType(ty));
    }
    return m;
  };

  // 5. Pure transition function `step : MachineState -> Event -> MachineState`
  lines.push("def step (ms : MachineState) (ev : Event) : MachineState :=");
  lines.push("  match ms.state, ev with");
  for (const st of checked.states) {
    // Group handlers by event name so multiple guarded handlers chain cleanly into `if ... else if ... else ms`!
    const byEvent = new Map<string, typeof st.onHandlers>();
    for (const h of st.onHandlers) {
      if (h.event === "*") continue;
      const list = byEvent.get(h.event) ?? [];
      list.push(h);
      byEvent.set(h.event, list);
    }
    for (const [evName, handlers] of byEvent) {
      const evCtor = eventCtorMap.get(evName) ?? leanIdent(evName);
      if (handlers.length === 1 && !handlers[0].guard) {
        const h = handlers[0];
        const pEnv = handlerParamEnv(h);
        const nextState = h.target?.state ?? findTransitionTarget(h.action) ?? st.name;
        const ctxUpdate = buildLeanCtxUpdate(h.action, ctxFieldTypes, viewNames, stringVars, pEnv);
        lines.push(`  | State.${leanIdent(st.name)}, Event.${evCtor} => { state := State.${leanIdent(nextState)}, ctx := ${ctxUpdate} }`);
      } else {
        lines.push(`  | State.${leanIdent(st.name)}, Event.${evCtor} =>`);
        let chain = "ms";
        for (let idx = handlers.length - 1; idx >= 0; idx--) {
          const h = handlers[idx];
          const pEnv = handlerParamEnv(h);
          const nextState = h.target?.state ?? findTransitionTarget(h.action) ?? st.name;
          const ctxUpdate = buildLeanCtxUpdate(h.action, ctxFieldTypes, viewNames, stringVars, pEnv);
          const body = `{ state := State.${leanIdent(nextState)}, ctx := ${ctxUpdate} }`;
          chain = h.guard ? `if ${exprToLean(h.guard, true, viewNames, stringVars, pEnv)} then ${body} else ${chain}` : body;
        }
        lines.push(`      ${chain}`);
      }
    }
    st.timers.forEach((tm, idx) => {
      const evName = `__timer_${st.name}_${idx}__`;
      const evCtor = eventCtorMap.get(evName) ?? leanIdent(evName);
      const nextState = tm.target?.state ?? findTransitionTarget(tm.action) ?? st.name;
      const ctxUpdate = buildLeanCtxUpdate(tm.action, ctxFieldTypes, viewNames, stringVars);
      lines.push(`  | State.${leanIdent(st.name)}, Event.${evCtor} => { state := State.${leanIdent(nextState)}, ctx := ${ctxUpdate} }`);
    });
  }
  lines.push("  | _, _ => ms");
  lines.push("");

  // 6. Safety Invariant (`invariant` + `ensure` + struct invariants on durable struct vars)
  const safetyProps = [...checked.program.invariants, ...checked.program.ensures];
  const safetyTerms: string[] = safetyProps.map((e) => exprToLeanProp(e, viewNames, stringVars));
  for (const v of userVars) {
    const rawT = v.typeName?.replace(/\?$/, "").trim();
    const sName =
      rawT && structsWithInvs.has(rawT)
        ? rawT
        : v.init.kind === "struct_lit" && structsWithInvs.has(v.init.structName)
          ? v.init.structName
          : v.init.kind === "call" &&
              v.init.callee.kind === "ident" &&
              v.init.callee.name.startsWith("__inv_check_") &&
              structsWithInvs.has(v.init.callee.name.slice(12))
            ? v.init.callee.name.slice(12)
            : undefined;
    if (sName) {
      safetyTerms.push(`${leanIdent(sName)}_invariant ms.ctx.${leanIdent(v.name)}`);
    }
  }
  const safetyExpr = safetyTerms.length === 0 ? "True" : safetyTerms.join(" ∧ ");
  lines.push(`def safetyInvariant (ms : MachineState) : Prop :=`);
  lines.push(`  ${safetyExpr}`);
  lines.push("");

  // 7. Liveness Goal (`eventually`)
  if (checked.program.eventuallyProps.length > 0) {
    const liveExpr = checked.program.eventuallyProps.map((e) => exprToLeanProp(e, viewNames, stringVars)).join(" ∧ ");
    lines.push("def livenessGoal (ms : MachineState) : Prop :=");
    lines.push(`  ${liveExpr}`);
    lines.push("");
  }

  // 8. Proof obligations
  lines.push("theorem init_satisfies_invariant : safetyInvariant initState := by");
  lines.push("  simp [safetyInvariant, initState]");
  lines.push("");
  lines.push("theorem step_preserves_invariant (ms : MachineState) (ev : Event)");
  lines.push("    (h : safetyInvariant ms) : safetyInvariant (step ms ev) := by");
  lines.push("  cases hs : ms.state <;> cases ev <;> simp [step, safetyInvariant, hs] at h ⊢ <;> try omega");
  lines.push("");
  lines.push(`end ${ns}`);
  return lines.join("\n") + "\n";
}

// ============================================================================
// Rung 4b: 1:1 TLA+ Exporter (`--emit-tla`)
// ============================================================================

export function emitTlaPlus(checked: CheckedProgram, moduleName = "VerinSpec"): string {
  const fTarget = formalTarget();
  const formalProg = lowerTargetMatchesInProgram(checked.program, fTarget);
  checked = { ...checked, program: formalProg, states: lowerTargetMatchesInStates(checked.states, fTarget) };
  const mod = sanitizeIdent(moduleName);
  const userVars = checked.program.vars.filter((v) => !isInternalCompilerVar(v.name));
  const userVarNameSet = new Set(userVars.map((v) => v.name));
  const stringVars = new Set(
    userVars
      .filter((v) => v.init.kind === "string" || v.init.kind === "raw" || v.typeName === "str" || v.typeName === "string")
      .map((v) => v.name),
  );
  const varNames = ["state", ...userVars.map((v) => sanitizeIdent(v.name))];
  const lines: string[] = [
    `---- MODULE ${mod} ----`,
    ...(formalProg.uses.includes("unsafe.wasm")
      ? [`\\* AUDIT NOTICE: source declares 'use unsafe.wasm'; modeling portable '_' fallback`]
      : []),
    "EXTENDS Naturals, Sequences, TLC",
    "",
  ];

  // Nominal enum, named bitset & struct type definitions (v0.5 / v0.9 payload enums)
  for (const en of checked.program.enums ?? []) {
    if (en.isPayloadEnum) {
      const parts = en.variants.map((v) => {
        if (v.fields && v.fields.length > 0) {
          const fs = v.fields.map((f) => `${sanitizeIdent(f.name)} : ${tlaDomainForType(f.typeName)}`).join(", ");
          return `[ tag : {"${v.name}"}, ${fs} ]`;
        }
        return `[ tag : {"${v.name}"} ]`;
      });
      lines.push(`${sanitizeIdent(en.name)} == ${parts.join(" \\cup ")}`);
    } else {
      lines.push(`${sanitizeIdent(en.name)} == { ${en.variants.map((v) => `"${v.name}"`).join(", ")} }`);
    }
  }
  for (const bs of checked.program.bitsets ?? []) {
    const legend = bs.flags.map((f) => `${f.name}=${f.mask} (bit ${f.bit})`).join(", ");
    lines.push(`\\* bitset ${bs.name}${bs.backingType ? ` : ${bs.backingType}` : ""}: ${legend}; ALL=${bs.allMask}`);
    lines.push(`${sanitizeIdent(bs.name)} == 0..${bs.allMask}`);
  }
  const tlaStructsWithInvs = new Set<string>();
  for (const st of checked.program.structs ?? []) {
    if (st.isPayloadEnumStruct) continue;
    const fs = st.fields.map((f) => `${sanitizeIdent(f.name)} : ${tlaDomainForType(f.typeName)}`).join(", ");
    lines.push(`${sanitizeIdent(st.name)} == [ ${fs} ]`);
    if (st.invariants && st.invariants.length > 0) {
      tlaStructsWithInvs.add(st.name);
      const selfEnv = new Map<string, string>([["self", "self"]]);
      const invTla = st.invariants.map((inv) => `(${exprToTla(inv, stringVars, selfEnv)})`).join(" /\\ ");
      lines.push(`${sanitizeIdent(st.name)}_Invariant(self) == ${invTla}`);
    }
  }
  if ((checked.program.enums?.length ?? 0) > 0 || (checked.program.bitsets?.length ?? 0) > 0 || (checked.program.structs?.length ?? 0) > 0) {
    lines.push("");
  }

  lines.push(`VARIABLES ${varNames.join(", ")}`);
  lines.push(`vars == <<${varNames.join(", ")}>>`);
  lines.push("");

  // Assume-guarantee `host fn` environment return domains
  for (const hf of checked.program.hostFns ?? []) {
    const dom = tlaDomainForType(hf.returnType);
    lines.push(`\\* Assume-guarantee host fn ${hf.name}(${hf.params.map((p) => `${p.name}: ${p.typeName ?? "any"}`).join(", ")}) : ${hf.returnType ?? "any"}`);
    lines.push(`${sanitizeIdent(hf.name)}_Domain == ${dom}`);
    for (const ens of hf.ensures) {
      lines.push(`\\* ensures: ${exprToTla(ens, stringVars)}`);
    }
  }
  if ((checked.program.hostFns?.length ?? 0) > 0) lines.push("");

  // Zero-arg expression views
  let tlaViews = 0;
  for (const vw of checked.program.views) {
    if (vw.params.length === 0 && vw.body.length === 1) {
      const s0 = vw.body[0];
      const vExpr = s0.kind === "expr" ? s0.expr : s0.kind === "return" ? s0.value : undefined;
      if (vExpr && vExpr.kind !== "record" && vExpr.kind !== "list") {
        lines.push(`${sanitizeIdent(vw.name)} == ${exprToTla(vExpr, stringVars)}`);
        tlaViews++;
      }
    }
  }
  if (tlaViews > 0) lines.push("");

  // Init
  lines.push("Init ==");
  lines.push(`  /\\ state = "${checked.manifest.initialState}"`);
  for (const v of userVars) {
    lines.push(`  /\\ ${sanitizeIdent(v.name)} = ${exprToTla(v.init, stringVars)}`);
  }
  lines.push("");

  // Actions
  const actionNames: string[] = [];
  const seenActions = new Map<string, number>();
  const uniqueActionName = (base: string): string => {
    const clean = sanitizeIdent(base);
    const n = (seenActions.get(clean) ?? 0) + 1;
    seenActions.set(clean, n);
    return n === 1 ? clean : `${clean}_${n}`;
  };
  const tlaParamEnv = (h: { params: string[]; paramTypes?: Array<string | undefined> }): Map<string, string> => {
    const m = new Map<string, string>();
    for (let i = 0; i < h.params.length; i++) {
      const pName = h.params[i];
      if (userVarNameSet.has(pName)) continue;
      const pt = h.paramTypes?.[i]?.trim();
      m.set(pName, pt === "str" || pt === "string" ? '""' : pt === "bool" || pt === "boolean" ? "FALSE" : "0");
    }
    return m;
  };
  for (const st of checked.states) {
    for (const h of st.onHandlers) {
      if (h.event === "*") continue;
      const act = uniqueActionName(`On_${st.name}_${h.event}`);
      actionNames.push(act);
      const pEnv = tlaParamEnv(h);
      const nextState = h.target?.state ?? findTransitionTarget(h.action) ?? st.name;
      lines.push(`${act} ==`);
      lines.push(`  /\\ state = "${st.name}"`);
      if (h.priorityOrder !== undefined) {
        // Occam PRI ALT strict priority: exclude higher-priority handlers' guards on the same event
        for (const higher of st.onHandlers) {
          if (
            higher.priorityOrder !== undefined &&
            higher.priorityOrder < h.priorityOrder &&
            (higher.event === h.event || higher.event === "*") &&
            higher.guard
          ) {
            const hEnv = tlaParamEnv(higher);
            lines.push(`  /\\ ~(${exprToTla(higher.guard, stringVars, hEnv)})`);
          }
        }
      }
      if (h.guard) lines.push(`  /\\ ${exprToTla(h.guard, stringVars, pEnv)}`);
      lines.push(`  /\\ state' = "${nextState}"`);
      emitTlaVarUpdates(lines, userVars.map((v) => v.name), h.action, stringVars, pEnv);
      lines.push("");
    }
    st.timers.forEach((tm, idx) => {
      const act = sanitizeIdent(`Timer_${st.name}_${idx}`);
      actionNames.push(act);
      const nextState = tm.target?.state ?? findTransitionTarget(tm.action) ?? st.name;
      lines.push(`${act} ==`);
      lines.push(`  /\\ state = "${st.name}"`);
      lines.push(`  /\\ state' = "${nextState}"`);
      emitTlaVarUpdates(lines, userVars.map((v) => v.name), tm.action, stringVars);
      lines.push("");
    });
  }

  lines.push("Next ==");
  if (actionNames.length === 0) {
    lines.push("  UNCHANGED vars");
  } else {
    for (const act of actionNames) lines.push(`  \\/ ${act}`);
  }
  lines.push("");

  // SafetyInv
  const safety = [...checked.program.invariants, ...checked.program.ensures];
  const tlaSafetyTerms = safety.map((s) => exprToTla(s, stringVars));
  for (const v of userVars) {
    const rawT = v.typeName?.replace(/\?$/, "").trim();
    const sName =
      rawT && tlaStructsWithInvs.has(rawT)
        ? rawT
        : v.init.kind === "struct_lit" && tlaStructsWithInvs.has(v.init.structName)
          ? v.init.structName
          : v.init.kind === "call" &&
              v.init.callee.kind === "ident" &&
              v.init.callee.name.startsWith("__inv_check_") &&
              tlaStructsWithInvs.has(v.init.callee.name.slice(12))
            ? v.init.callee.name.slice(12)
            : undefined;
    if (sName) {
      tlaSafetyTerms.push(`${sanitizeIdent(sName)}_Invariant(${sanitizeIdent(v.name)})`);
    }
  }
  lines.push("SafetyInv ==");
  if (tlaSafetyTerms.length === 0) lines.push("  TRUE");
  else for (const s of tlaSafetyTerms) lines.push(`  /\\ ${s}`);
  lines.push("");

  // Liveness
  if (checked.program.eventuallyProps.length > 0) {
    lines.push("Liveness ==");
    for (const l of checked.program.eventuallyProps) {
      lines.push(`  /\\ <>(${exprToTla(l, stringVars)})`);
    }
    lines.push("");
  }

  lines.push("Spec == Init /\\ [][Next]_vars");
  lines.push("====");
  return lines.join("\n") + "\n";
}

function sanitizeIdent(s: string): string {
  const clean = s.replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z]/.test(clean) ? clean : `S_${clean}`;
}

function leanIdent(s: string): string {
  const clean = sanitizeIdent(s);
  const reserved = new Set(["end", "def", "match", "where", "if", "then", "else", "in", "do", "let", "return"]);
  return reserved.has(clean) ? `${clean}_` : clean;
}

function leanTypeFromName(typeName?: string): string {
  if (!typeName) return "Int";
  let base = typeName.trim();
  const isOpt = base.endsWith("?");
  if (isOpt) base = base.slice(0, -1).trim();
  if (base.startsWith("soa ")) base = base.slice(4).trim();
  if (base.startsWith("aos ")) base = base.slice(4).trim();
  const isArr = base.endsWith("[]");
  if (isArr) base = base.slice(0, -2).trim();
  const svi = getSimdVectorInfo(base);
  if (svi) {
    let t = `Fin ${svi.lanes} -> ${leanTypeFromName(svi.elem)}`;
    if (isArr) t = `Array (${t})`;
    if (isOpt) t = `Option (${t})`;
    return t;
  }
  const smi = getSimdMaskInfo(base);
  if (smi) {
    let t = `Fin ${smi.lanes} -> Bool`;
    if (isArr) t = `Array (${t})`;
    if (isOpt) t = `Option (${t})`;
    return t;
  }
  const scalarMap: Record<string, string> = {
    bool: "Bool", boolean: "Bool",
    str: "String", string: "String",
    bytes: "ByteArray",
    u8: "UInt8", u16: "UInt16", u32: "UInt32", u64: "UInt64",
    i8: "Int8", i16: "Int16", i32: "Int32", i64: "Int64",
    int: "Int", f32: "Float", f64: "Float", float: "Float",
  };
  let t = scalarMap[base] ?? (/^[A-Z]/.test(base) ? leanIdent(base) : "Int");
  if (isArr) t = `Array ${t}`;
  if (isOpt) t = `Option ${t}`;
  return t;
}

function tlaDomainForType(typeName?: string): string {
  if (!typeName) return "Int";
  let base = typeName.trim().replace(/\?$/, "").replace(/^(soa|aos)\s+/, "");
  if (base.endsWith("[]")) return `Seq(${tlaDomainForType(base.slice(0, -2))})`;
  const svi = getSimdVectorInfo(base);
  if (svi) return `[0..${svi.lanes - 1} -> ${tlaDomainForType(svi.elem)}]`;
  const smi = getSimdMaskInfo(base);
  if (smi) return `[0..${smi.lanes - 1} -> BOOLEAN]`;
  if (base === "bool" || base === "boolean") return "BOOLEAN";
  if (base === "str" || base === "string") return "STRING";
  if (base === "u8") return "0..255";
  if (base === "u16") return "0..65535";
  if (base === "u32" || base === "u64") return "Nat";
  if (/^[A-Z]/.test(base)) return sanitizeIdent(base);
  return "Int";
}

function inferLeanType(expr: Expr, typeName?: string): string {
  if (typeName) return leanTypeFromName(typeName);
  if (expr.kind === "bool") return "Bool";
  if (expr.kind === "string" || expr.kind === "raw") return "String";
  if (expr.kind === "struct_lit") return leanIdent(expr.structName);
  return "Int";
}

function findTransitionTarget(stmts: Stmt[]): string | undefined {
  for (const s of stmts) {
    if (s.kind === "transition") return s.target.state;
    if (s.kind === "if") {
      const t = findTransitionTarget(s.thenBranch) ?? findTransitionTarget(s.elseBranch);
      if (t) return t;
    }
    if (s.kind === "expr" && s.expr.kind === "match") {
      for (const arm of s.expr.arms) {
        const t = findTransitionTarget(arm.body);
        if (t) return t;
      }
    }
  }
  return undefined;
}

function buildLeanCtxUpdate(
  stmts: Stmt[],
  ctxFieldTypes: Map<string, string>,
  viewNames?: Set<string>,
  stringVars?: Set<string>,
  paramEnv?: Map<string, string>,
): string {
  const updates = new Map<string, string>();
  for (const s of stmts) {
    if (s.kind === "assign") {
      const lhsTy = ctxFieldTypes.get(s.name);
      if (!lhsTy) continue;
      const k = leanIdent(s.name);
      const rhs =
        s.value.kind === "ident" && isInternalCompilerVar(s.value.name)
          ? leanDefaultForType(lhsTy)
          : exprToLean(s.value, true, viewNames, stringVars, paramEnv);
      if (s.op === "=") updates.set(k, rhs);
      else if (s.op === "+=") {
        const op = stringVars?.has(s.name) ? "++" : "+";
        updates.set(k, `(${updates.get(k) ?? `ms.ctx.${k}`}) ${op} ${rhs}`);
      } else if (s.op === "-=") {
        updates.set(k, `(${updates.get(k) ?? `ms.ctx.${k}`}) - ${rhs}`);
      }
    }
  }
  if (updates.size === 0) return "ms.ctx";
  return `{ ms.ctx with ${Array.from(updates.entries()).map(([k, v]) => `${k} := ${v}`).join(", ")} }`;
}

function exprToLean(
  expr: Expr,
  useCtx: boolean,
  viewNames?: Set<string>,
  stringVars?: Set<string>,
  paramEnv?: Map<string, string>,
): string {
  switch (expr.kind) {
    case "int":
    case "float":
      return String(Math.trunc(expr.value));
    case "bool":
      return expr.value ? "true" : "false";
    case "string":
      return `"${expr.parts.map((p) => (p.kind === "text" ? p.value : "")).join("")}"`;
    case "list":
      return `#[${(expr.items ?? []).map((el) => exprToLean(el, useCtx, viewNames, stringVars, paramEnv)).join(", ")}]`;
    case "ident":
      if (paramEnv?.has(expr.name)) return paramEnv.get(expr.name)!;
      if (isInternalCompilerVar(expr.name)) return "0";
      if (useCtx && viewNames?.has(expr.name)) return `(${leanIdent(expr.name)} ms)`;
      return useCtx ? `ms.ctx.${leanIdent(expr.name)}` : leanIdent(expr.name);
    case "prop":
      if (expr.object.kind === "ident" && /^[A-Z]/.test(expr.object.name)) {
        return `${leanIdent(expr.object.name)}.${leanIdent(expr.prop)}`;
      }
      return `${exprToLean(expr.object, useCtx, viewNames, stringVars, paramEnv)}.${leanIdent(expr.prop)}`;
    case "index":
      return `(${exprToLean(expr.object, useCtx, viewNames, stringVars, paramEnv)}.getD (${exprToLean(expr.index, useCtx, viewNames, stringVars, paramEnv)}).toNat 0)`;
    case "quantifier": {
      const iv = leanIdent(expr.iterVar);
      const subEnv = new Map(paramEnv ?? []);
      subEnv.set(expr.iterVar, iv);
      if (expr.domain.kind === "range") {
        const lo = exprToLean(expr.domain.start, useCtx, viewNames, stringVars, paramEnv);
        const hi = exprToLean(expr.domain.end, useCtx, viewNames, stringVars, paramEnv);
        const qFn = expr.op === "forall" ? "all" : "any";
        const span = expr.domain.inclusive ? `((${hi}) - (${lo}) + 1).toNat` : `((${hi}) - (${lo})).toNat`;
        const body = exprToLean(expr.body, useCtx, viewNames, stringVars, subEnv);
        return `(List.range ${span} |>.${qFn} fun _k => let ${iv} : Int := (${lo}) + Int.ofNat _k; ${body})`;
      }
      const dom = exprToLean(expr.domain, useCtx, viewNames, stringVars, paramEnv);
      const qFn = expr.op === "forall" ? "all" : "any";
      const body = exprToLean(expr.body, useCtx, viewNames, stringVars, subEnv);
      return `(${dom}.${qFn} fun ${iv} => ${body})`;
    }
    case "struct_lit": {
      if (expr.payloadVariant) {
        const prefix = `__${expr.payloadVariant}_`;
        const pArgs = expr.entries
          .filter((e) => e.key !== "__tag")
          .map((e) => exprToLean(e.value, useCtx, viewNames, stringVars, paramEnv));
        const ctor = `${leanIdent(expr.structName)}.${leanIdent(expr.payloadVariant)}`;
        return pArgs.length > 0 ? `(${ctor} ${pArgs.join(" ")})` : ctor;
      }
      const fs = expr.entries.map((e) => `${leanIdent(e.key)} := ${exprToLean(e.value, useCtx, viewNames, stringVars, paramEnv)}`).join(", ");
      return `{ ${fs} : ${leanIdent(expr.structName)} }`;
    }
    case "struct_with": {
      const fs = expr.entries.map((e) => `${leanIdent(e.key)} := ${exprToLean(e.value, useCtx, viewNames, stringVars, paramEnv)}`).join(", ");
      return `{ ${exprToLean(expr.base, useCtx, viewNames, stringVars, paramEnv)} with ${fs} }`;
    }
    case "unary":
      return expr.op === "!" ? `(!${exprToLean(expr.expr, useCtx, viewNames, stringVars, paramEnv)})` : `(-${exprToLean(expr.expr, useCtx, viewNames, stringVars, paramEnv)})`;
    case "ternary":
      return `(if ${exprToLean(expr.cond, useCtx, viewNames, stringVars, paramEnv)} then ${exprToLean(expr.thenExpr, useCtx, viewNames, stringVars, paramEnv)} else ${exprToLean(expr.elseExpr, useCtx, viewNames, stringVars, paramEnv)})`;
    case "binary": {
      const op =
        expr.op === "+" && (isStringTypedExpr(expr.left, stringVars) || isStringTypedExpr(expr.right, stringVars))
          ? "++"
          : expr.op;
      return `(${exprToLean(expr.left, useCtx, viewNames, stringVars, paramEnv)} ${op} ${exprToLean(expr.right, useCtx, viewNames, stringVars, paramEnv)})`;
    }
    case "call":
      if (
        expr.callee.kind === "ident" &&
        (expr.callee.name === "inState" || expr.callee.name === "in_state") &&
        expr.args[0]?.kind === "ident"
      ) {
        return `(ms.state == State.${leanIdent(expr.args[0].name)})`;
      }
      if (
        expr.callee.kind === "prop" &&
        expr.callee.object.kind === "ident" &&
        expr.callee.object.name === "math" &&
        expr.args.length === 2
      ) {
        const a = exprToLean(expr.args[0], useCtx, viewNames, stringVars, paramEnv);
        const b = exprToLean(expr.args[1], useCtx, viewNames, stringVars, paramEnv);
        if (expr.callee.prop === "band") return `(Int.ofNat (Int.toNat ${a} &&& Int.toNat ${b}))`;
        if (expr.callee.prop === "bor") return `(Int.ofNat (Int.toNat ${a} ||| Int.toNat ${b}))`;
      }
      if (expr.callee.kind === "ident") {
        if (expr.callee.name.startsWith("__inv_check_") && expr.args.length === 1) {
          return exprToLean(expr.args[0]!, useCtx, viewNames, stringVars, paramEnv);
        }
        const sti = getSimdTypeInfo(expr.callee.name);
        if (sti) {
          const vals = expr.args.map((a) => exprToLean(a, useCtx, viewNames, stringVars, paramEnv)).join(", ");
          return `(fun (i : Fin ${sti.lanes}) => #[${vals}][i.val]!)`;
        }
      }
      if (expr.callee.kind === "prop") {
        const p = expr.callee.prop;
        const obj = expr.callee.object;
        if (obj.kind === "ident") {
          const sti = getSimdTypeInfo(obj.name);
          if (sti) {
            if (p === "zero") {
              const def = sti.kind === "mask" ? "false" : sti.isFloat ? "0.0" : "0";
              return `(fun (_ : Fin ${sti.lanes}) => ${def})`;
            }
            if (p === "splat" && expr.args.length === 1) {
              return `(fun (_ : Fin ${sti.lanes}) => ${exprToLean(expr.args[0]!, useCtx, viewNames, stringVars, paramEnv)})`;
            }
          }
        }
        if (p === "any" && expr.args.length === 0) {
          const m = exprToLean(obj, useCtx, viewNames, stringVars, paramEnv);
          return `(List.finRange _ |>.any ${m})`;
        }
        if (p === "all" && expr.args.length === 0) {
          const m = exprToLean(obj, useCtx, viewNames, stringVars, paramEnv);
          return `(List.finRange _ |>.all ${m})`;
        }
        if (p === "none" && expr.args.length === 0) {
          const m = exprToLean(obj, useCtx, viewNames, stringVars, paramEnv);
          return `(!(List.finRange _ |>.any ${m}))`;
        }
        if (p === "select" && expr.args.length === 2) {
          const m = exprToLean(obj, useCtx, viewNames, stringVars, paramEnv);
          const a = exprToLean(expr.args[0]!, useCtx, viewNames, stringVars, paramEnv);
          const b = exprToLean(expr.args[1]!, useCtx, viewNames, stringVars, paramEnv);
          return `(fun i => if ${m} i then ${a} i else ${b} i)`;
        }
        if (p === "with" && expr.args.length === 2) {
          const v = exprToLean(obj, useCtx, viewNames, stringVars, paramEnv);
          const k = exprToLean(expr.args[0]!, useCtx, viewNames, stringVars, paramEnv);
          const val = exprToLean(expr.args[1]!, useCtx, viewNames, stringVars, paramEnv);
          return `(fun i => if i.val == Int.toNat (${k}) then ${val} else ${v} i)`;
        }
      }
      {
        const bw = resolveBitwiseMethodCall(expr);
        if (bw) {
          const a = exprToLean(bw.receiver, useCtx, viewNames, stringVars, paramEnv);
          const b = bw.arg ? exprToLean(bw.arg, useCtx, viewNames, stringVars, paramEnv) : "";
          if (bw.op === "and") return `(Int.ofNat (Int.toNat ${a} &&& Int.toNat ${b}))`;
          if (bw.op === "or") return `(Int.ofNat (Int.toNat ${a} ||| Int.toNat ${b}))`;
          if (bw.op === "xor") return `(Int.ofNat (Int.toNat ${a} ^^^ Int.toNat ${b}))`;
          if (bw.op === "not") return `(Int.ofNat (UInt32.toNat (~~~ (UInt32.ofNat (Int.toNat ${a})))))`;
          if (bw.op === "and.not") return `(Int.ofNat (UInt32.toNat ((UInt32.ofNat (Int.toNat ${a})) &&& (~~~ (UInt32.ofNat (Int.toNat ${b}))))))`;
          if (bw.op === "shl") return `(Int.ofNat ((Int.toNat ${a}) <<< (Int.toNat ${b} % 32)))`;
          if (bw.op === "shr") return `(${a} / (Int.ofNat (2 ^ (Int.toNat ${b} % 32))))`;
          if (bw.op === "shr.u") return `(Int.ofNat (UInt32.toNat ((UInt32.ofNat (Int.toNat ${a})) >>> (UInt32.ofNat (Int.toNat ${b} % 32)))))`;
        }
      }
      return "true";
    case "match": {
      const subj = exprToLean(expr.subject, useCtx, viewNames, stringVars, paramEnv);
      let chain = "0";
      for (let i = expr.arms.length - 1; i >= 0; i--) {
        const arm = expr.arms[i];
        const lastStmt = arm.body[arm.body.length - 1];
        const bodyStr = lastStmt?.kind === "expr" ? exprToLean(lastStmt.expr, useCtx, viewNames, stringVars, paramEnv) : "0";
        const cond = patternCondLean(subj, arm.pattern, arm.guard, useCtx);
        chain = cond === "true" ? bodyStr : `(if ${cond} then ${bodyStr} else ${chain})`;
      }
      return chain;
    }
    default:
      return "true";
  }
}

function patternCondLean(subj: string, pat: MatchPattern, guard: Expr | undefined, useCtx: boolean): string {
  const base = (() => {
    switch (pat.kind) {
      case "wildcard":
      case "binding":
        return "true";
      case "literal":
        if (typeof pat.value === "string") return `(${subj} == "${pat.value}")`;
        if (typeof pat.value === "boolean") return `(${subj} == ${pat.value ? "true" : "false"})`;
        if (pat.value === null) return "true";
        return `(${subj} == ${Math.trunc(pat.value)})`;
      case "enum_variant":
        return `(${subj} == ${leanIdent(pat.enumName)}.${leanIdent(pat.variant)})`;
      case "range":
        return `(${subj} >= ${Math.trunc(pat.start)} && ${subj} ${pat.inclusive ? "<=" : "<"} ${Math.trunc(pat.end)})`;
      case "or":
        return `(${pat.patterns.map((p) => patternCondLean(subj, p, undefined, useCtx)).join(" || ")})`;
      case "record":
        return "true";
    }
  })();
  if (!guard) return base;
  const g = exprToLean(guard, useCtx);
  return base === "true" ? g : `(${base} && ${g})`;
}

function exprToLeanProp(expr: Expr, viewNames?: Set<string>, stringVars?: Set<string>, paramEnv?: Map<string, string>): string {
  switch (expr.kind) {
    case "bool":
      return expr.value ? "True" : "False";
    case "quantifier": {
      const iv = leanIdent(expr.iterVar);
      const subEnv = new Map(paramEnv ?? []);
      subEnv.set(expr.iterVar, iv);
      const qSym = expr.op === "forall" ? "∀" : "∃";
      const conn = expr.op === "forall" ? "→" : "∧";
      if (expr.domain.kind === "range") {
        const lo = exprToLean(expr.domain.start, true, viewNames, stringVars, paramEnv);
        const hi = exprToLean(expr.domain.end, true, viewNames, stringVars, paramEnv);
        const hiOp = expr.domain.inclusive ? "≤" : "<";
        const body = exprToLeanProp(expr.body, viewNames, stringVars, subEnv);
        return `(${qSym} ${iv} : Int, (${lo} ≤ ${iv} ∧ ${iv} ${hiOp} ${hi}) ${conn} ${body})`;
      }
      const dom = exprToLean(expr.domain, true, viewNames, stringVars, paramEnv);
      const body = exprToLeanProp(expr.body, viewNames, stringVars, subEnv);
      return `(${qSym} ${iv}, (${iv} ∈ ${dom}) ${conn} ${body})`;
    }
    case "unary":
      return expr.op === "!" ? `¬(${exprToLeanProp(expr.expr, viewNames, stringVars, paramEnv)})` : `(-${exprToLean(expr.expr, true, viewNames, stringVars, paramEnv)})`;
    case "binary": {
      if (expr.op === "&&") return `(${exprToLeanProp(expr.left, viewNames, stringVars, paramEnv)} ∧ ${exprToLeanProp(expr.right, viewNames, stringVars, paramEnv)})`;
      if (expr.op === "||") return `(${exprToLeanProp(expr.left, viewNames, stringVars, paramEnv)} ∨ ${exprToLeanProp(expr.right, viewNames, stringVars, paramEnv)})`;
      if (expr.op === "==") return `(${exprToLean(expr.left, true, viewNames, stringVars, paramEnv)} = ${exprToLean(expr.right, true, viewNames, stringVars, paramEnv)})`;
      if (expr.op === "!=") return `(${exprToLean(expr.left, true, viewNames, stringVars, paramEnv)} ≠ ${exprToLean(expr.right, true, viewNames, stringVars, paramEnv)})`;
      return `(${exprToLean(expr.left, true, viewNames, stringVars, paramEnv)} ${expr.op} ${exprToLean(expr.right, true, viewNames, stringVars, paramEnv)})`;
    }
    case "call":
      if (
        expr.callee.kind === "ident" &&
        (expr.callee.name === "inState" || expr.callee.name === "in_state") &&
        expr.args[0]?.kind === "ident"
      ) {
        return `(ms.state = State.${leanIdent(expr.args[0].name)})`;
      }
      if (expr.callee.kind === "prop" && expr.args.length === 0) {
        const p = expr.callee.prop;
        if (p === "any" || p === "all" || p === "none") {
          return `(${exprToLean(expr, true, viewNames, stringVars, paramEnv)} = true)`;
        }
      }
      return "True";
    case "ident":
      if (viewNames?.has(expr.name)) return `(${leanIdent(expr.name)} ms = true)`;
      return `(ms.ctx.${leanIdent(expr.name)} = true)`;
    default:
      return "True";
  }
}

function emitTlaVarUpdates(
  lines: string[],
  allVars: string[],
  stmts: Stmt[],
  stringVars?: Set<string>,
  paramEnv?: Map<string, string>,
): void {
  const allowed = new Set(allVars);
  const modified = new Map<string, string>();
  for (const s of stmts) {
    if (s.kind === "assign") {
      if (!allowed.has(s.name)) continue;
      const k = sanitizeIdent(s.name);
      const rhs =
        s.value.kind === "ident" && isInternalCompilerVar(s.value.name)
          ? (stringVars?.has(s.name) ? '""' : "0")
          : exprToTla(s.value, stringVars, paramEnv);
      if (s.op === "=") modified.set(k, rhs);
      else if (s.op === "+=") modified.set(k, `${k} ${stringVars?.has(s.name) ? "\\o" : "+"} ${rhs}`);
      else if (s.op === "-=") modified.set(k, `${k} - ${rhs}`);
    }
  }
  const unchanged: string[] = [];
  for (const raw of allVars) {
    const k = sanitizeIdent(raw);
    if (modified.has(k)) lines.push(`  /\\ ${k}' = ${modified.get(k)}`);
    else unchanged.push(k);
  }
  if (unchanged.length === 1) lines.push(`  /\\ UNCHANGED ${unchanged[0]}`);
  else if (unchanged.length > 1) lines.push(`  /\\ UNCHANGED <<${unchanged.join(", ")}>>`);
}

function tlaBitAndConst(x: string, mask: number): string {
  const m = mask >>> 0;
  if (m === 0) return "0";
  if ((m & (m - 1)) === 0) return `(((${x} \\div ${m}) % 2) * ${m})`;
  if (((m + 1) & m) === 0) return `(${x} % ${m + 1})`;
  const terms: string[] = [];
  for (let b = 0; b < 31; b++) {
    const bitVal = 1 << b;
    if ((m & bitVal) !== 0) terms.push(`(((${x} \\div ${bitVal}) % 2) * ${bitVal})`);
  }
  return terms.length === 1 ? terms[0] : `(${terms.join(" + ")})`;
}

function tlaBitOrConst(x: string, mask: number): string {
  const m = mask >>> 0;
  if (m === 0) return x;
  const adds: string[] = [];
  for (let b = 0; b < 31; b++) {
    const bitVal = 1 << b;
    if ((m & bitVal) !== 0) adds.push(`(IF ((${x} \\div ${bitVal}) % 2) = 0 THEN ${bitVal} ELSE 0)`);
  }
  return `(${x} + ${adds.join(" + ")})`;
}

function exprToTla(expr: Expr, stringVars?: Set<string>, paramEnv?: Map<string, string>): string {
  switch (expr.kind) {
    case "int":
    case "float":
      return String(Math.trunc(expr.value));
    case "bool":
      return expr.value ? "TRUE" : "FALSE";
    case "string":
      return `"${expr.parts.map((p) => (p.kind === "text" ? p.value : "")).join("")}"`;
    case "list":
      return `<<${(expr.items ?? []).map((el) => exprToTla(el, stringVars, paramEnv)).join(", ")}>>`;
    case "ident":
      if (paramEnv?.has(expr.name)) return paramEnv.get(expr.name)!;
      if (isInternalCompilerVar(expr.name)) return "0";
      return sanitizeIdent(expr.name);
    case "prop":
      if (expr.object.kind === "ident" && /^[A-Z]/.test(expr.object.name)) {
        return `"${expr.prop}"`;
      }
      return `${exprToTla(expr.object, stringVars, paramEnv)}.${sanitizeIdent(expr.prop)}`;
    case "index":
      return `${exprToTla(expr.object, stringVars, paramEnv)}[${exprToTla(expr.index, stringVars, paramEnv)}]`;
    case "quantifier": {
      const iv = sanitizeIdent(expr.iterVar);
      const subEnv = new Map(paramEnv ?? []);
      subEnv.set(expr.iterVar, iv);
      const qSym = expr.op === "forall" ? "\\A" : "\\E";
      const body = exprToTla(expr.body, stringVars, subEnv);
      if (expr.domain.kind === "range") {
        const lo = exprToTla(expr.domain.start, stringVars, paramEnv);
        const hi = exprToTla(expr.domain.end, stringVars, paramEnv);
        const hiBound = expr.domain.inclusive ? hi : `(${hi} - 1)`;
        return `(${qSym} ${iv} \\in (${lo})..${hiBound} : ${body})`;
      }
      const dom = exprToTla(expr.domain, stringVars, paramEnv);
      return `(${qSym} ${iv} \\in DOMAIN ${dom} : ${body})`;
    }
    case "struct_lit": {
      if (expr.payloadVariant) {
        const prefix = `__${expr.payloadVariant}_`;
        const fields = [
          `tag |-> "${expr.payloadVariant}"`,
          ...expr.entries
            .filter((e) => e.key !== "__tag")
            .map((e) => {
              const fn = e.key.startsWith(prefix) ? e.key.slice(prefix.length) : e.key;
              return `${sanitizeIdent(fn)} |-> ${exprToTla(e.value, stringVars, paramEnv)}`;
            }),
        ];
        return `[ ${fields.join(", ")} ]`;
      }
      const fs = expr.entries.map((e) => `${sanitizeIdent(e.key)} |-> ${exprToTla(e.value, stringVars, paramEnv)}`).join(", ");
      return `[ ${fs} ]`;
    }
    case "struct_with": {
      const fs = expr.entries.map((e) => `!.${sanitizeIdent(e.key)} = ${exprToTla(e.value, stringVars, paramEnv)}`).join(", ");
      return `[ ${exprToTla(expr.base, stringVars, paramEnv)} EXCEPT ${fs} ]`;
    }
    case "unary":
      return expr.op === "!" ? `~(${exprToTla(expr.expr, stringVars, paramEnv)})` : `(-${exprToTla(expr.expr, stringVars, paramEnv)})`;
    case "ternary":
      return `(IF ${exprToTla(expr.cond, stringVars, paramEnv)} THEN ${exprToTla(expr.thenExpr, stringVars, paramEnv)} ELSE ${exprToTla(expr.elseExpr, stringVars, paramEnv)})`;
    case "binary": {
      const map: Record<string, string> = { "==": "=", "!=": "#", "&&": "/\\", "||": "\\/" };
      const op =
        expr.op === "+" && (isStringTypedExpr(expr.left, stringVars) || isStringTypedExpr(expr.right, stringVars))
          ? "\\o"
          : map[expr.op] ?? expr.op;
      return `(${exprToTla(expr.left, stringVars, paramEnv)} ${op} ${exprToTla(expr.right, stringVars, paramEnv)})`;
    }
    case "call":
      if (
        expr.callee.kind === "ident" &&
        (expr.callee.name === "inState" || expr.callee.name === "in_state") &&
        expr.args[0]?.kind === "ident"
      ) {
        return `(state = "${expr.args[0].name}")`;
      }
      if (
        expr.callee.kind === "prop" &&
        expr.callee.object.kind === "ident" &&
        expr.callee.object.name === "math" &&
        expr.args.length === 2
      ) {
        const a = exprToTla(expr.args[0], stringVars, paramEnv);
        const b = expr.args[1];
        if (expr.callee.prop === "band" && b.kind === "int") return tlaBitAndConst(a, Math.trunc(b.value));
        if (expr.callee.prop === "bor" && b.kind === "int") return tlaBitOrConst(a, Math.trunc(b.value));
      }
      if (expr.callee.kind === "ident") {
        if (expr.callee.name.startsWith("__inv_check_") && expr.args.length === 1) {
          return exprToTla(expr.args[0]!, stringVars, paramEnv);
        }
        const sti = getSimdTypeInfo(expr.callee.name);
        if (sti) {
          const vals = expr.args.map((a) => exprToTla(a, stringVars, paramEnv)).join(", ");
          return `<<${vals}>>`;
        }
      }
      if (expr.callee.kind === "prop") {
        const p = expr.callee.prop;
        const obj = expr.callee.object;
        if (obj.kind === "ident") {
          const sti = getSimdTypeInfo(obj.name);
          if (sti) {
            if (p === "zero") {
              const def = sti.kind === "mask" ? "FALSE" : "0";
              return `[i \\in 0..${sti.lanes - 1} |-> ${def}]`;
            }
            if (p === "splat" && expr.args.length === 1) {
              return `[i \\in 0..${sti.lanes - 1} |-> ${exprToTla(expr.args[0]!, stringVars, paramEnv)}]`;
            }
          }
        }
        if (p === "any" && expr.args.length === 0) {
          const m = exprToTla(obj, stringVars, paramEnv);
          return `(\\E i \\in DOMAIN ${m} : ${m}[i])`;
        }
        if (p === "all" && expr.args.length === 0) {
          const m = exprToTla(obj, stringVars, paramEnv);
          return `(\\A i \\in DOMAIN ${m} : ${m}[i])`;
        }
        if (p === "none" && expr.args.length === 0) {
          const m = exprToTla(obj, stringVars, paramEnv);
          return `(~(\\E i \\in DOMAIN ${m} : ${m}[i]))`;
        }
        if (p === "select" && expr.args.length === 2) {
          const m = exprToTla(obj, stringVars, paramEnv);
          const a = exprToTla(expr.args[0]!, stringVars, paramEnv);
          const b = exprToTla(expr.args[1]!, stringVars, paramEnv);
          return `[i \\in DOMAIN ${m} |-> IF ${m}[i] THEN ${a}[i] ELSE ${b}[i]]`;
        }
        if (p === "with" && expr.args.length === 2) {
          const v = exprToTla(obj, stringVars, paramEnv);
          const k = exprToTla(expr.args[0]!, stringVars, paramEnv);
          const val = exprToTla(expr.args[1]!, stringVars, paramEnv);
          return `[${v} EXCEPT ![${k}] = ${val}]`;
        }
      }
      {
        const bw = resolveBitwiseMethodCall(expr);
        if (bw) {
          const a = exprToTla(bw.receiver, stringVars, paramEnv);
          const b = bw.arg;
          if (bw.op === "and" && b?.kind === "int") return tlaBitAndConst(a, Math.trunc(b.value));
          if (bw.op === "or" && b?.kind === "int") return tlaBitOrConst(a, Math.trunc(b.value));
          if (bw.op === "shl" && b?.kind === "int") return `((${a} * ${2 ** (Math.trunc(b.value) & 31)}) % 4294967296)`;
          if (bw.op === "shr" && b?.kind === "int") return `(${a} \\div ${2 ** (Math.trunc(b.value) & 31)})`;
          if (bw.op === "shr.u" && b?.kind === "int") return `(((${a}) % 4294967296) \\div ${2 ** (Math.trunc(b.value) & 31)})`;
          if (bw.op === "not") return `(4294967295 - ((${a}) % 4294967296))`;
        }
      }
      return "TRUE";
    case "match": {
      const subj = exprToTla(expr.subject, stringVars, paramEnv);
      const clauses = expr.arms.map((arm) => {
        const lastStmt = arm.body[arm.body.length - 1];
        const bodyStr = lastStmt?.kind === "expr" ? exprToTla(lastStmt.expr, stringVars, paramEnv) : "0";
        if (arm.pattern.kind === "wildcard" && !arm.guard) return `OTHER -> ${bodyStr}`;
        const cond = patternCondTla(subj, arm.pattern, arm.guard);
        return `${cond} -> ${bodyStr}`;
      });
      return `(CASE ${clauses.join(" [] ")})`;
    }
    default:
      return "TRUE";
  }
}

function patternCondTla(subj: string, pat: MatchPattern, guard: Expr | undefined): string {
  const base = (() => {
    switch (pat.kind) {
      case "wildcard":
      case "binding":
        return "TRUE";
      case "literal":
        if (typeof pat.value === "string") return `(${subj} = "${pat.value}")`;
        if (typeof pat.value === "boolean") return `(${subj} = ${pat.value ? "TRUE" : "FALSE"})`;
        if (pat.value === null) return "TRUE";
        return `(${subj} = ${Math.trunc(pat.value)})`;
      case "enum_variant":
        return `(${subj} = "${pat.variant}")`;
      case "range":
        return `(${subj} >= ${Math.trunc(pat.start)} /\\ ${subj} ${pat.inclusive ? "<=" : "<"} ${Math.trunc(pat.end)})`;
      case "or":
        return `(${pat.patterns.map((p) => patternCondTla(subj, p, undefined)).join(" \\/ ")})`;
      case "record":
        return "TRUE";
    }
  })();
  if (!guard) return base;
  const g = exprToTla(guard);
  return base === "TRUE" ? g : `(${base} /\\ ${g})`;
}
