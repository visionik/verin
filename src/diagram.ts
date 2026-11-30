import type { CheckedProgram } from "./checker.ts";
import type { StateHierarchyNode, Stmt } from "./ast.ts";

export function toMermaid(checked: CheckedProgram): string {
  const hierarchy = checked.program.stateHierarchy;
  const hasCompound = Boolean(hierarchy?.some((h) => h.isCompound));
  const mId = (name: string) => (hasCompound ? name.replace(/[^A-Za-z0-9_]/g, "_") : name);

  const lines: string[] = ["stateDiagram-v2"];
  lines.push(`  [*] --> ${mId(checked.manifest.initialState)}`);

  if (hasCompound && hierarchy) {
    const byParent = new Map<string | undefined, StateHierarchyNode[]>();
    for (const h of hierarchy) {
      const list = byParent.get(h.parent) ?? [];
      list.push(h);
      byParent.set(h.parent, list);
    }
    const emitTree = (parentName: string | undefined, indent: string) => {
      for (const node of byParent.get(parentName) ?? []) {
        const id = mId(node.name);
        if (node.isCompound) {
          lines.push(`${indent}state "${node.shortName}" as ${id} {`);
          if (node.initialChild) {
            lines.push(`${indent}  [*] --> ${mId(node.initialChild)}`);
          }
          emitTree(node.name, indent + "  ");
          lines.push(`${indent}}`);
        } else if (node.parent) {
          lines.push(`${indent}state "${node.shortName}" as ${id}`);
        }
      }
    };
    emitTree(undefined, "  ");
  }

  const collectTransitions = (stmts: Stmt[], out: Set<string>) => {
    for (const s of stmts) {
      if (s.kind === "transition") out.add(s.target.state);
      else if (s.kind === "if") {
        collectTransitions(s.thenBranch, out);
        collectTransitions(s.elseBranch, out);
      } else if (s.kind === "for") {
        collectTransitions(s.body, out);
      } else if (s.kind === "expr") {
        if (s.expr.kind === "match") {
          for (const arm of s.expr.arms) collectTransitions(arm.body, out);
        } else if (s.expr.kind === "cd") {
          collectTransitions(s.expr.body, out);
        }
      }
    }
  };

  const seenEdges = new Set<string>();
  const pushEdge = (src: string, dest: string, label?: string) => {
    const key = `${src}|${dest}|${label ?? ""}`;
    if (seenEdges.has(key)) return;
    seenEdges.add(key);
    lines.push(label ? `  ${src} --> ${dest}: ${label}` : `  ${src} --> ${dest}`);
  };

  for (const st of checked.states) {
    const srcId = mId(st.name);
    const direct = new Set<string>();
    collectTransitions(st.entry, direct);
    collectTransitions(st.body, direct);
    for (const dest of direct) {
      pushEdge(srcId, mId(dest));
    }
    // Track prefix wildcard handlers (`on err.*`) so redundant concrete expansions (`on err.build`) are collapsed.
    const prefixWildcards = st.onHandlers
      .filter((h) => h.event.endsWith(".*"))
      .map((h) => h.event.slice(0, -1));
    const isCoveredByPrefix = (ev: string) =>
      !ev.endsWith(".*") && prefixWildcards.some((pfx) => ev.startsWith(pfx));

    for (const h of st.onHandlers) {
      if (isCoveredByPrefix(h.event)) continue;
      if (h.target) {
        pushEdge(srcId, mId(h.target.state), `on ${h.event}`);
      }
      const nested = new Set<string>();
      collectTransitions(h.action, nested);
      for (const dest of nested) {
        // Avoid noisy duplicate edges to the same target already reachable unconditionally via `entry`/`always`.
        if (direct.has(dest) && h.target?.state !== dest) continue;
        pushEdge(srcId, mId(dest), `on ${h.event}`);
      }
    }
    for (const tm of st.timers) {
      if (tm.target) {
        pushEdge(srcId, mId(tm.target.state), `${tm.kind} ${tm.durationRaw}`);
      }
    }
    if (st.isFinal) {
      pushEdge(srcId, "[*]");
    }
  }

  return lines.join("\n") + "\n";
}
