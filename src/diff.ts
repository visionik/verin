import type { CapabilityManifest, StateManifestEntry } from "./checker.ts";
import { isInternalCompilerVar } from "./target.ts";

export interface StateEventDiff {
  state: string;
  addedEvents: string[];
  removedEvents: string[];
  timersBefore: number;
  timersAfter: number;
}

export interface SemanticDiffIssue {
  severity: "breaking" | "warning" | "info";
  code:
    | "STATE_REMOVED_WITHOUT_MIGRATION"
    | "STATE_FINAL_CHANGED"
    | "REQUIRED_INPUT_ADDED"
    | "CAPABILITY_ESCALATION"
    | "WRITE_ESCALATION"
    | "EVENT_REMOVED"
    | "VIEW_REMOVED"
    | "VAR_REMOVED"
    | "INVARIANT_REMOVED"
    | "HOST_FN_ADDED"
    | "HOST_FN_REMOVED"
    | "HOST_FN_SIGNATURE_CHANGED"
    | "HOST_FN_CONTRACT_WEAKENED"
    | "VERSION_UNCHANGED";
  message: string;
}

export interface SemanticDiffResult {
  compatible: boolean;
  hasMigrationHandler: boolean;
  fromVersion: string;
  toVersion: string;
  states: {
    added: string[];
    removed: string[];
    modified: StateEventDiff[];
  };
  capabilities: {
    added: string[];
    removed: string[];
    writesBefore: boolean;
    writesAfter: boolean;
  };
  vars: {
    added: string[];
    removed: string[];
  };
  views: {
    added: string[];
    removed: string[];
  };
  inputs: {
    added: Array<{ name: string; hasDefault: boolean }>;
    removed: string[];
  };
  safety: {
    invariantsBefore: number;
    invariantsAfter: number;
    eventuallyBefore: number;
    eventuallyAfter: number;
  };
  issues: SemanticDiffIssue[];
}

function setDiff(after: Iterable<string>, before: Iterable<string>): { added: string[]; removed: string[] } {
  const bSet = new Set(before);
  const aSet = new Set(after);
  const added = [...aSet].filter((x) => !bSet.has(x)).sort();
  const removed = [...bSet].filter((x) => !aSet.has(x)).sort();
  return { added, removed };
}

/**
 * Compute a semantic statechart, capability, and durability-migration diff between two Verin manifests.
 * Flags breaking changes that could strand live durable snapshots or silently escalate permissions.
 */
export function diffManifests(
  before: CapabilityManifest,
  after: CapabilityManifest,
): SemanticDiffResult {
  const issues: SemanticDiffIssue[] = [];
  const hasMigrationHandler = (after.migrations ?? []).includes(before.version);

  const beforeStates = new Map<string, StateManifestEntry>(before.states.map((s) => [s.name, s]));
  const afterStates = new Map<string, StateManifestEntry>(after.states.map((s) => [s.name, s]));
  const stateDiff = setDiff(afterStates.keys(), beforeStates.keys());

  const modifiedStates: StateEventDiff[] = [];
  for (const [name, oldSt] of beforeStates) {
    const newSt = afterStates.get(name);
    if (!newSt) {
      if (!oldSt.isFinal && !hasMigrationHandler) {
        issues.push({
          severity: "breaking",
          code: "STATE_REMOVED_WITHOUT_MIGRATION",
          message: `Active state '${name}' was removed without a 'migrate from "${before.version}"' handler (live snapshots paused in '${name}' would strand).`,
        });
      }
      continue;
    }
    if (oldSt.isFinal !== newSt.isFinal) {
      issues.push({
        severity: hasMigrationHandler ? "warning" : "breaking",
        code: "STATE_FINAL_CHANGED",
        message: `State '${name}' changed finality (${oldSt.isFinal ? "final -> active" : "active -> final"}).`,
      });
    }
    const evDiff = setDiff(newSt.events, oldSt.events);
    const tBefore = oldSt.timers.length;
    const tAfter = newSt.timers.length;
    if (evDiff.added.length > 0 || evDiff.removed.length > 0 || tBefore !== tAfter) {
      modifiedStates.push({
        state: name,
        addedEvents: evDiff.added,
        removedEvents: evDiff.removed,
        timersBefore: tBefore,
        timersAfter: tAfter,
      });
    }
    for (const remEv of evDiff.removed) {
      issues.push({
        severity: "warning",
        code: "EVENT_REMOVED",
        message: `Event '${remEv}' was removed from state '${name}' (existing callers sending '${remEv}' will be refused).`,
      });
    }
  }

  const capDiff = setDiff(after.capabilities, before.capabilities);
  for (const cap of capDiff.added) {
    issues.push({
      severity: "warning",
      code: "CAPABILITY_ESCALATION",
      message: `Capability escalation: new module requests '${cap}' (not required in v${before.version}).`,
    });
  }
  if (!before.writes && after.writes) {
    issues.push({
      severity: "warning",
      code: "WRITE_ESCALATION",
      message: `Write escalation: module changed from read-only to performing write operations.`,
    });
  }

  const varDiff = setDiff(
    after.vars.map((v) => v.name).filter((n) => !isInternalCompilerVar(n)),
    before.vars.map((v) => v.name).filter((n) => !isInternalCompilerVar(n)),
  );
  for (const rv of varDiff.removed) {
    issues.push({
      severity: "info",
      code: "VAR_REMOVED",
      message: `Durable var '${rv}' was removed (ignored on restored snapshots).`,
    });
  }

  const viewDiff = setDiff(
    after.views.map((v) => v.name),
    before.views.map((v) => v.name),
  );
  for (const rv of viewDiff.removed) {
    issues.push({
      severity: "warning",
      code: "VIEW_REMOVED",
      message: `Pure view '${rv}' was removed (existing query callers will fail).`,
    });
  }

  const oldInputNames = new Set(before.inputs.map((i) => i.name));
  const newInputNames = new Set(after.inputs.map((i) => i.name));
  const addedInputs = after.inputs.filter((i) => !oldInputNames.has(i.name));
  const removedInputs = [...oldInputNames].filter((n) => !newInputNames.has(n)).sort();
  for (const inp of addedInputs) {
    if (!inp.hasDefault && !hasMigrationHandler) {
      issues.push({
        severity: "breaking",
        code: "REQUIRED_INPUT_ADDED",
        message: `New required input '${inp.name}' added without default value or 'migrate from "${before.version}"' handler.`,
      });
    }
  }

  if (after.invariantCount < before.invariantCount) {
    issues.push({
      severity: "warning",
      code: "INVARIANT_REMOVED",
      message: `Safety regression: invariant count decreased (${before.invariantCount} -> ${after.invariantCount}).`,
    });
  }

  // Host platform callback (`host fn`) ABI & assume-guarantee contract diff
  const oldHostFns = new Map((before.hostFns ?? []).map((h) => [h.name, h]));
  const newHostFns = new Map((after.hostFns ?? []).map((h) => [h.name, h]));
  for (const [name, nh] of newHostFns) {
    const oh = oldHostFns.get(name);
    if (!oh) {
      issues.push({
        severity: "breaking",
        code: "HOST_FN_ADDED",
        message: `New host fn '${name}' required by module (existing host bindings without '${name}' will trap).`,
      });
      continue;
    }
    const oldSig = `${oh.params.map((p) => p.typeName ?? "any").join(",")}=>${oh.returnType ?? "any"}`;
    const newSig = `${nh.params.map((p) => p.typeName ?? "any").join(",")}=>${nh.returnType ?? "any"}`;
    if (oldSig !== newSig) {
      issues.push({
        severity: "breaking",
        code: "HOST_FN_SIGNATURE_CHANGED",
        message: `host fn '${name}' signature changed (${oldSig} -> ${newSig}).`,
      });
    }
    if (nh.ensuresCount < oh.ensuresCount) {
      issues.push({
        severity: "warning",
        code: "HOST_FN_CONTRACT_WEAKENED",
        message: `host fn '${name}' postcondition count decreased (${oh.ensuresCount} -> ${nh.ensuresCount}).`,
      });
    }
  }
  for (const [name] of oldHostFns) {
    if (!newHostFns.has(name)) {
      issues.push({
        severity: "info",
        code: "HOST_FN_REMOVED",
        message: `host fn '${name}' was removed from module requirements.`,
      });
    }
  }

  const hasStructuralChanges =
    stateDiff.added.length > 0 ||
    stateDiff.removed.length > 0 ||
    modifiedStates.length > 0 ||
    varDiff.added.length > 0 ||
    varDiff.removed.length > 0 ||
    capDiff.added.length > 0 ||
    capDiff.removed.length > 0;
  if (hasStructuralChanges && before.version === after.version) {
    issues.push({
      severity: "info",
      code: "VERSION_UNCHANGED",
      message: `Workflow structure changed while version remained '${before.version}'. Consider bumping 'version' for clean durable migration tracking.`,
    });
  }

  const compatible = !issues.some((i) => i.severity === "breaking");
  return {
    compatible,
    hasMigrationHandler,
    fromVersion: before.version,
    toVersion: after.version,
    states: {
      added: stateDiff.added,
      removed: stateDiff.removed,
      modified: modifiedStates,
    },
    capabilities: {
      added: capDiff.added,
      removed: capDiff.removed,
      writesBefore: before.writes,
      writesAfter: after.writes,
    },
    vars: varDiff,
    views: viewDiff,
    inputs: {
      added: addedInputs,
      removed: removedInputs,
    },
    safety: {
      invariantsBefore: before.invariantCount,
      invariantsAfter: after.invariantCount,
      eventuallyBefore: before.eventuallyCount,
      eventuallyAfter: after.eventuallyCount,
    },
    issues,
  };
}

export function formatSemanticDiff(diff: SemanticDiffResult): string {
  const lines: string[] = [];
  lines.push(
    `Verin Semantic Diff: v${diff.fromVersion} -> v${diff.toVersion} | ${diff.compatible ? "COMPATIBLE" : "BREAKING"}` +
      (diff.hasMigrationHandler ? ` (migrate from "${diff.fromVersion}" present)` : ""),
  );
  if (diff.states.added.length) lines.push(`  + states: ${diff.states.added.join(", ")}`);
  if (diff.states.removed.length) lines.push(`  - states: ${diff.states.removed.join(", ")}`);
  for (const m of diff.states.modified) {
    const parts: string[] = [];
    if (m.addedEvents.length) parts.push(`+on(${m.addedEvents.join(", ")})`);
    if (m.removedEvents.length) parts.push(`-on(${m.removedEvents.join(", ")})`);
    if (m.timersBefore !== m.timersAfter) parts.push(`timers ${m.timersBefore}->${m.timersAfter}`);
    lines.push(`  ~ state ${m.state}: ${parts.join(" | ")}`);
  }
  if (diff.capabilities.added.length) lines.push(`  + caps: ${diff.capabilities.added.join(", ")}`);
  if (diff.capabilities.removed.length) lines.push(`  - caps: ${diff.capabilities.removed.join(", ")}`);
  if (diff.vars.added.length) lines.push(`  + vars: ${diff.vars.added.join(", ")}`);
  if (diff.vars.removed.length) lines.push(`  - vars: ${diff.vars.removed.join(", ")}`);
  if (diff.views.added.length) lines.push(`  + views: ${diff.views.added.join(", ")}`);
  if (diff.views.removed.length) lines.push(`  - views: ${diff.views.removed.join(", ")}`);
  if (diff.issues.length > 0) {
    lines.push("Issues:");
    for (const iss of diff.issues) {
      lines.push(`  [${iss.severity.toUpperCase()}] ${iss.code}: ${iss.message}`);
    }
  } else {
    lines.push("  No migration or capability issues detected.");
  }
  return lines.join("\n") + "\n";
}
