import type { CheckedProgram } from "./checker.ts";
import type { FrameSpec } from "./codec.ts";
import { toMermaid } from "./diagram.ts";
import { flowToMermaid } from "./flow.ts";

export interface DoctestCase {
  title: string;
  source: string;
}

export function renderFrameAscii(spec: FrameSpec): string {
  const bitWidth = (t: string): number => {
    if (t === "u4") return 4;
    if (t === "u8") return 8;
    if (t === "u16be" || t === "u16le") return 16;
    if (t === "u24be" || t === "u24le") return 24;
    if (t === "u32be" || t === "u32le") return 32;
    return 32; // variable bytes[...] occupies full row
  };

  const lines: string[] = [
    " 0                   1                   2                   3",
    " 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1",
    "+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+",
  ];

  let curBits = 0;
  let row = "|";

  const flushRow = () => {
    if (curBits > 0) {
      const pad = (32 - curBits) * 2;
      row += " ".repeat(Math.max(0, pad - 1)) + "|";
      lines.push(row);
      lines.push("+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+");
      curBits = 0;
      row = "|";
    }
  };

  for (const f of spec.fields) {
    const bits = bitWidth(f.type);
    const isVar = f.type.startsWith("bytes[");
    if (isVar) {
      flushRow();
      const label = ` ${f.name}: ${f.type} (variable) `;
      const inner = centerPad(label, 63);
      lines.push(`|${inner}|`);
      lines.push("+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+");
      continue;
    }
    if (curBits + bits > 32) flushRow();
    const cellChars = bits * 2 - 1;
    const label = `${f.name}:${f.type}`;
    row += centerPad(label.slice(0, cellChars), cellChars) + "|";
    curBits += bits;
    if (curBits === 32) {
      lines.push(row);
      lines.push("+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+");
      curBits = 0;
      row = "|";
    }
  }
  flushRow();
  return lines.join("\n");
}

function centerPad(s: string, width: number): string {
  if (s.length >= width) return s.slice(0, width);
  const left = Math.floor((width - s.length) / 2);
  const right = width - s.length - left;
  return " ".repeat(left) + s + " ".repeat(right);
}

export function generateMarkdownDocs(checked: CheckedProgram, title = "Verin Module"): string {
  const prog = checked.program;
  const manifest = checked.manifest;
  const out: string[] = [];

  out.push(`# ${title}`);
  out.push("");
  if (prog.doc) {
    out.push(prog.doc);
    out.push("");
  }
  if (prog.unitName) {
    out.push(`## Unit \`${prog.unitName}\``);
    out.push("");
    if (prog.unitInterfaceDoc) {
      out.push(prog.unitInterfaceDoc);
      out.push("");
    }
  }

  // Diagram section
  out.push("## Architecture Diagram");
  out.push("");
  out.push("```mermaid");
  if (prog.flows.length > 0) {
    out.push(flowToMermaid(prog.flows[0]).trimEnd());
  } else {
    out.push(toMermaid(checked).trimEnd());
  }
  out.push("```");
  out.push("");

  // Capability & Security Manifest
  out.push("## Capability & Security Manifest");
  out.push("");
  out.push(`- **Capabilities:** ${manifest.capabilities.length > 0 ? manifest.capabilities.map((c) => `\`${c}\``).join(", ") : "_none (pure WASM)_"}`);
  out.push(`- **Has writes / side effects:** \`${manifest.writes}\``);
  out.push(`- **Initial state:** \`${manifest.initialState}\``);
  if (manifest.finalStates.length > 0) {
    out.push(`- **Final states:** ${manifest.finalStates.map((s) => `\`${s}\``).join(", ")}`);
  }
  if (manifest.secrets.length > 0) {
    out.push(`- **Secrets (opaque handles):** ${manifest.secrets.map((s) => `\`${s.name}\` (\`${s.key}\`)`).join(", ")}`);
  }
  if (manifest.invariantCount > 0) {
    out.push(`- **Invariants enforced:** ${manifest.invariantCount}`);
  }
  out.push("");

  // Inputs
  if (prog.inputs.length > 0) {
    out.push("## Inputs");
    out.push("");
    out.push("| Name | Type | Default | Description |");
    out.push("| :--- | :--- | :--- | :--- |");
    for (const inp of prog.inputs) {
      out.push(`| \`${inp.name}\` | \`${inp.typeName ?? "any"}\` | ${inp.defaultExpr ? "yes" : "required"} | ${oneLine(inp.doc)} |`);
    }
    out.push("");
  }

  // States
  const realStates = checked.states.filter((s) => s.name !== "__main__");
  if (realStates.length > 0) {
    out.push("## States");
    out.push("");
    out.push("| State | Kind | Params | Events / Timers | Description |");
    out.push("| :--- | :--- | :--- | :--- | :--- |");
    for (const st of realStates) {
      const kind = st.isFinal ? "final" : "state";
      const params = st.params.map((p) => (p.typeName ? `${p.name}: ${p.typeName}` : p.name)).join(", ");
      const triggers = [
        ...st.onHandlers.map((h) => `on \`${h.event}\``),
        ...st.timers.map((t) => `${t.kind} \`${t.durationRaw}\``),
      ].join(", ");
      out.push(`| \`${st.name}\` | ${kind} | \`${params || "—"}\` | ${triggers || "—"} | ${oneLine(st.doc)} |`);
    }
    out.push("");
  }

  // Host Platform Callbacks (v0.7+)
  if ((prog.hostFns?.length ?? 0) > 0) {
    out.push("## Host Platform Callbacks (`host fn`)");
    out.push("");
    out.push("| Name | Signature | Ensures Clauses | Description |");
    out.push("| :--- | :--- | ---: | :--- |");
    for (const hf of prog.hostFns!) {
      const sig = `(${hf.params.map((p) => (p.typeName ? `${p.name}: ${p.typeName}` : p.name)).join(", ")})${hf.returnType ? `: ${hf.returnType}` : ""}`;
      out.push(`| \`${hf.name}\` | \`${sig}\` | ${hf.ensures.length} | ${oneLine(hf.doc)} |`);
    }
    out.push("");
  }

  // Structural Protocols (v0.8+)
  if ((prog.impls?.length ?? 0) > 0) {
    out.push("## Structural Protocols (`impl`)");
    out.push("");
    out.push("| Protocol | Target Type | Pure Methods |");
    out.push("| :--- | :--- | :--- |");
    for (const im of prog.impls!) {
      const mList = im.methods.map((m) => `\`${m.name}\``).join(", ");
      out.push(`| \`${im.protocol}\` | \`${im.targetType}\` | ${mList} |`);
    }
    out.push("");
  }

  // Structs & Value Methods (v0.8+ TP7-slim)
  if ((prog.structs?.length ?? 0) > 0) {
    out.push("## Structs");
    out.push("");
    for (const st of prog.structs!) {
      const hdr = st.parent ? `struct ${st.name}(${st.parent})` : `struct ${st.name}`;
      out.push(`### \`${hdr}\``);
      if (st.doc) out.push(`\n${st.doc}`);
      out.push("");
      if (st.fields.length > 0) {
        out.push("| Field | Type | Visibility | Default |");
        out.push("| :--- | :--- | :--- | :--- |");
        for (const f of st.fields) {
          out.push(`| \`${f.name}\` | \`${f.typeName}\` | ${f.visibility ?? "public"} | ${f.defaultExpr ? "yes" : "required"} |`);
        }
        out.push("");
      }
      if ((st.invariants?.length ?? 0) > 0) {
        out.push(`- **Invariants:** ${st.invariants!.length}`);
        out.push("");
      }
      const stMethods = prog.fns.filter((f) => f.methodOf === st.name && !f.name.startsWith("__inv_check_"));
      if (stMethods.length > 0) {
        out.push("| Method | Purity | Signature | Description |");
        out.push("| :--- | :--- | :--- | :--- |");
        for (const m of stMethods) {
          const shortName = m.name.startsWith(`${st.name}__`) ? m.name.slice(st.name.length + 2).replace(/__/g, ".") : m.name;
          const sig = `(${m.params.map((p) => `${p.mutable ? "var " : ""}${p.name}${p.typeName ? `: ${p.typeName}` : ""}`).join(", ")})${m.returnType ? `: ${m.returnType}` : ""}`;
          out.push(`| \`${shortName}\` | ${m.isPure ? "pure" : "fn"} | \`${sig}\` | ${oneLine(m.doc)} |`);
        }
        out.push("");
      }
    }
  }

  // Pure Functions (excluding internal lowered __impl_ / __inv_check_ / __u_ helpers)
  const pureFns = prog.fns.filter((f) => f.isPure && !f.name.startsWith("__impl_") && !f.name.startsWith("__inv_check_") && !f.name.startsWith("__u_") && !f.methodOf);
  if (pureFns.length > 0) {
    out.push("## Pure Functions");
    out.push("");
    out.push("| Name | Signature | Description |");
    out.push("| :--- | :--- | :--- |");
    for (const fn of pureFns) {
      const displayName = fn.name.replace(/__/g, ".");
      const sig = `(${fn.params.map((p) => `${p.mutable ? "var " : ""}${p.name}${p.typeName ? `: ${p.typeName}` : ""}`).join(", ")})${fn.returnType ? `: ${fn.returnType}` : ""}`;
      out.push(`| \`${displayName}\` | \`${sig}\` | ${oneLine(fn.doc)} |`);
    }
    out.push("");
  }

  // Packed Bitsets (v0.6+)
  if ((prog.bitsets?.length ?? 0) > 0) {
    out.push("## Packed Bitsets");
    out.push("");
    for (const bs of prog.bitsets!) {
      out.push(`### \`bitset ${bs.name} : ${bs.backingType}\``);
      out.push("");
      out.push("| Bit | Mask | Flag |");
      out.push("| ---: | :--- | :--- |");
      for (const f of bs.flags) {
        out.push(`| ${f.bit} | \`0x${f.mask.toString(16).padStart(2, "0")}\` | \`${f.name}\` |`);
      }
      out.push("");
    }
  }

  // Binary Frames (RFC ASCII Bit Layouts!)
  if (prog.frames.length > 0) {
    out.push("## Binary Wire Frames");
    out.push("");
    for (const fr of prog.frames) {
      out.push(`### \`frame ${fr.name}\``);
      if (fr.doc) out.push(`\n${fr.doc}`);
      out.push("");
      out.push("```text");
      out.push(renderFrameAscii({ name: fr.name, fields: fr.fields, maxBytes: fr.maxBytes }));
      out.push("```");
      out.push("");
    }
  }

  // Grammars (ABNF / EBNF)
  if (prog.grammars.length > 0) {
    out.push("## Streaming Grammars");
    out.push("");
    for (const gr of prog.grammars) {
      out.push(`### \`grammar ${gr.name} : ${gr.dialect}\``);
      if (gr.doc) out.push(`\n${gr.doc}`);
      out.push("");
      out.push(`\`\`\`${gr.dialect}`);
      out.push(gr.source);
      out.push("```");
      out.push("");
    }
  }

  return out.join("\n");
}

export function extractDoctests(checked: CheckedProgram): DoctestCase[] {
  const cases: DoctestCase[] = [];
  const docSources: Array<{ owner: string; doc?: string }> = [
    { owner: "module", doc: checked.program.doc },
    { owner: "interface", doc: checked.program.unitInterfaceDoc },
    ...checked.states.map((s) => ({ owner: `state ${s.name}`, doc: s.doc })),
    ...checked.program.machines.map((m) => ({ owner: `machine ${m.name}`, doc: m.doc })),
    ...checked.program.protocols.map((p) => ({ owner: `protocol ${p.name}`, doc: p.doc })),
    ...(checked.program.structs ?? []).map((s) => ({ owner: `struct ${s.name}`, doc: s.doc })),
    ...checked.program.fns.map((f) => ({ owner: `fn ${f.name}`, doc: f.doc })),
  ];

  const fenceRe = /```(?:verin|statescript|st)\n([\s\S]*?)```/g;
  for (const item of docSources) {
    if (!item.doc) continue;
    let idx = 0;
    let m: RegExpExecArray | null;
    while ((m = fenceRe.exec(item.doc)) !== null) {
      idx++;
      cases.push({
        title: `doctest (${item.owner} #${idx})`,
        source: m[1].trim(),
      });
    }
  }
  return cases;
}

function oneLine(doc?: string): string {
  if (!doc) return "—";
  return doc.split("\n")[0].replace(/\|/g, "\\|").trim() || "—";
}
