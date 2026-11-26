import type { CheckedProgram } from "./checker.ts";
import type { Stmt } from "./ast.ts";

export function toMermaid(checked: CheckedProgram): string {
  const lines: string[] = ["stateDiagram-v2"];
  lines.push(`  [*] --> ${checked.manifest.initialState}`);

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

  for (const st of checked.states) {
    const direct = new Set<string>();
    collectTransitions(st.entry, direct);
    collectTransitions(st.body, direct);
    for (const dest of direct) {
      lines.push(`  ${st.name} --> ${dest}`);
    }
    for (const h of st.onHandlers) {
      if (h.target) {
        lines.push(`  ${st.name} --> ${h.target.state}: on ${h.event}`);
      }
      const nested = new Set<string>();
      collectTransitions(h.action, nested);
      for (const dest of nested) {
        lines.push(`  ${st.name} --> ${dest}: on ${h.event}`);
      }
    }
    for (const tm of st.timers) {
      if (tm.target) {
        lines.push(`  ${st.name} --> ${tm.target.state}: ${tm.kind} ${tm.durationRaw}`);
      }
    }
    if (st.isFinal) {
      lines.push(`  ${st.name} --> [*]`);
    }
  }

  return lines.join("\n") + "\n";
}
