import type { CheckedProgram } from "./checker.ts";
import { formatDocoptMarkdown } from "./docopt.ts";
import type { FrameSpec } from "./codec.ts";
import type { FnDecl, Program, StateDecl } from "./ast.ts";
import { parse } from "./parser.ts";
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
  const visibleStructs = (prog.structs ?? []).filter((s) => !s.isPayloadEnumStruct);
  if (visibleStructs.length > 0) {
    out.push("## Structs");
    out.push("");
    for (const st of visibleStructs) {
      const kw = st.isObject ? "object" : "struct";
      const hdr = st.parent ? `${kw} ${st.name}(${st.parent})` : `${kw} ${st.name}`;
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

  // Grammars (ABNF / EBNF / Docopt)
  if (prog.grammars.length > 0) {
    out.push("## Grammars & CLI Specifications");
    out.push("");
    for (const gr of prog.grammars) {
      if (gr.dialect === "docopt") {
        out.push(formatDocoptMarkdown(gr));
        continue;
      }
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

function formatGenericParams(typeParams?: Array<{ name: string; constType?: string }>): string {
  if (!typeParams || typeParams.length === 0) return "";
  return `[${typeParams.map((p) => (p.constType ? `${p.name}: ${p.constType}` : p.name)).join(", ")}]`;
}

function formatFnSignature(fn: FnDecl): string {
  const prefix = fn.isPure ? "pure fn" : "fn";
  const tp = formatGenericParams(fn.typeParams);
  const params = fn.params
    .map((p) => `${p.mutable ? "var " : ""}${p.name}${p.typeName ? `: ${p.typeName}` : ""}${p.defaultExpr ? " = ..." : ""}`)
    .join(", ");
  const ret = fn.returnType ? `: ${fn.returnType}` : "";
  return `${prefix} ${fn.name}${tp}(${params})${ret}`;
}

export interface InterfaceSummaryData {
  file?: string;
  unit?: string;
  doc?: string;
  interfaceDoc?: string;
  uses: string[];
  consts: Array<{ name: string; typeName?: string; doc?: string }>;
  enums: Array<{ name: string; variants: string[]; doc?: string }>;
  bitsets: Array<{ name: string; backingType: string; flags: string[]; doc?: string }>;
  structs: Array<{
    name: string;
    isObject?: boolean;
    parent?: string;
    doc?: string;
    fields: Array<{ name: string; typeName: string; visibility: string; hasDefault: boolean }>;
    invariantCount: number;
    methods: Array<{ name: string; signature: string; pure: boolean; doc?: string }>;
  }>;
  impls: Array<{ protocol: string; targetType: string; methods: string[] }>;
  fns: Array<{ name: string; signature: string; pure: boolean; doc?: string }>;
  hostFns: Array<{ name: string; signature: string; ensuresCount: number; doc?: string }>;
  inputs: Array<{ name: string; typeName?: string; hasDefault: boolean; doc?: string }>;
  accepts: Array<{ name: string; params: string[] }>;
  emits: Array<{ name: string; params: string[] }>;
  views: Array<{ name: string; signature: string; doc?: string }>;
  states: Array<{ name: string; isFinal: boolean; params: string[]; events: string[]; timers: string[]; doc?: string }>;
  flows: string[];
}

/**
 * Extracts a structured signature-only interface representation from a `.verin` source string
 * without executing lowering/WASM codegen or leaking private `impl { ... }` internals.
 */
export function extractInterfaceData(source: string, fileLabel?: string): InterfaceSummaryData {
  const prog: Program = parse(source);
  const firstLine = (d?: string) => (d ? d.split("\n")[0]?.trim() || undefined : undefined);

  const collectStates = (sts: StateDecl[]): InterfaceSummaryData["states"] => {
    const out: InterfaceSummaryData["states"] = [];
    for (const st of sts) {
      if (st.name === "__main__") continue;
      out.push({
        name: st.name,
        isFinal: st.isFinal,
        params: st.params.map((p) => (p.typeName ? `${p.name}: ${p.typeName}` : p.name)),
        events: st.onHandlers.map((h) => h.event),
        timers: st.timers.map((t) => `${t.kind} ${t.durationRaw}`),
        ...(firstLine(st.doc) ? { doc: firstLine(st.doc) } : {}),
      });
      if (st.children && st.children.length > 0) out.push(...collectStates(st.children));
    }
    return out;
  };

  return {
    ...(fileLabel ? { file: fileLabel } : {}),
    ...(prog.unitName ? { unit: prog.unitName } : {}),
    ...(firstLine(prog.doc) ? { doc: firstLine(prog.doc) } : {}),
    ...(firstLine(prog.unitInterfaceDoc) ? { interfaceDoc: firstLine(prog.unitInterfaceDoc) } : {}),
    uses: [
      ...prog.uses.map((u) => u.capability),
      ...(prog.imports ?? []).map((i) => i.alias ? `${i.specifier} as ${i.alias}` : i.specifier),
    ],
    consts: (prog.consts ?? []).map((c) => ({
      name: c.name,
      ...(c.typeName ? { typeName: c.typeName } : {}),
      ...(firstLine(c.doc) ? { doc: firstLine(c.doc) } : {}),
    })),
    enums: (prog.enums ?? []).map((e) => ({
      name: `${e.name}${formatGenericParams(e.typeParams)}`,
      variants: e.variants.map((v) =>
        v.fields && v.fields.length > 0
          ? `${v.name}(${v.fields.map((f) => `${f.name}: ${f.typeName}`).join(", ")})`
          : v.name,
      ),
      ...(firstLine(e.doc) ? { doc: firstLine(e.doc) } : {}),
    })),
    bitsets: (prog.bitsets ?? []).map((b) => ({
      name: b.name,
      backingType: b.backingType,
      flags: b.flags.map((f) => f.name),
      ...(firstLine(b.doc) ? { doc: firstLine(b.doc) } : {}),
    })),
    structs: (prog.structs ?? []).map((st) => ({
      name: `${st.name}${formatGenericParams(st.typeParams)}`,
      ...(st.isObject ? { isObject: true } : {}),
      ...(st.parent ? { parent: st.parent } : {}),
      ...(firstLine(st.doc) ? { doc: firstLine(st.doc) } : {}),
      fields: st.fields.map((f) => ({
        name: f.name,
        typeName: f.typeName,
        visibility: f.visibility ?? "public",
        hasDefault: Boolean(f.defaultExpr),
      })),
      invariantCount: st.invariants?.length ?? 0,
      methods: (st.methods ?? []).map((m) => ({
        name: m.name,
        signature: formatFnSignature(m),
        pure: Boolean(m.isPure),
        ...(firstLine(m.doc) ? { doc: firstLine(m.doc) } : {}),
      })),
    })),
    impls: (prog.impls ?? []).map((im) => ({
      protocol: im.protocol,
      targetType: im.targetType,
      methods: im.methods.map((m) => m.name),
    })),
    fns: prog.fns.map((fn) => ({
      name: fn.name,
      signature: formatFnSignature(fn),
      pure: Boolean(fn.isPure),
      ...(firstLine(fn.doc) ? { doc: firstLine(fn.doc) } : {}),
    })),
    hostFns: (prog.hostFns ?? []).map((hf) => ({
      name: hf.name,
      signature: `host fn ${hf.name}(${hf.params.map((p) => (p.typeName ? `${p.name}: ${p.typeName}` : p.name)).join(", ")})${hf.returnType ? `: ${hf.returnType}` : ""}`,
      ensuresCount: hf.ensures.length,
      ...(firstLine(hf.doc) ? { doc: firstLine(hf.doc) } : {}),
    })),
    inputs: prog.inputs.map((inp) => ({
      name: inp.name,
      ...(inp.typeName ? { typeName: inp.typeName } : {}),
      hasDefault: Boolean(inp.defaultExpr),
      ...(firstLine(inp.doc) ? { doc: firstLine(inp.doc) } : {}),
    })),
    accepts: prog.accepts.map((a) => ({
      name: a.name,
      params: a.params.map((p) => (p.typeName ? `${p.name}: ${p.typeName}` : p.name)),
    })),
    emits: prog.emits.map((e) => ({
      name: e.name,
      params: e.params.map((p) => (p.typeName ? `${p.name}: ${p.typeName}` : p.name)),
    })),
    views: prog.views.map((vw) => ({
      name: vw.name,
      signature: `view ${vw.name}${vw.params.length > 0 ? `(${vw.params.map((p) => (p.typeName ? `${p.name}: ${p.typeName}` : p.name)).join(", ")})` : ""}${vw.typeName ? `: ${vw.typeName}` : ""}`,
      ...(firstLine(vw.doc) ? { doc: firstLine(vw.doc) } : {}),
    })),
    states: collectStates(prog.states),
    flows: prog.flows.map((fl) => fl.name),
  };
}

/**
 * Generates a compact, token-frugal signature-only view of any `.verin` file or `unit`
 * (`verin doc --interface <file|dir>`), omitting all function bodies and private `impl { ... }` internals.
 */
export function generateInterfaceSummary(source: string, fileLabel?: string): string {
  const data = extractInterfaceData(source, fileLabel);
  const out: string[] = [];

  if (fileLabel) out.push(`// interface: ${fileLabel}`);
  if (data.doc) out.push(`/// ${data.doc}`);
  if (data.unit) out.push(`unit ${data.unit}`);
  if (data.interfaceDoc) out.push(`/// ${data.interfaceDoc}`);
  if (data.uses.length > 0) out.push(`use ${data.uses.join(", ")}`);

  for (const c of data.consts) {
    if (c.doc) out.push(`/// ${c.doc}`);
    out.push(`const ${c.name}${c.typeName ? `: ${c.typeName}` : ""}`);
  }
  for (const e of data.enums) {
    if (e.doc) out.push(`/// ${e.doc}`);
    out.push(`enum ${e.name} { ${e.variants.join(", ")} }`);
  }
  for (const b of data.bitsets) {
    if (b.doc) out.push(`/// ${b.doc}`);
    out.push(`bitset ${b.name}: ${b.backingType} { ${b.flags.join(", ")} }`);
  }
  for (const st of data.structs) {
    if (st.doc) out.push(`/// ${st.doc}`);
    const kw = st.isObject ? "object" : "struct";
    const hdr = st.parent ? `${kw} ${st.name}(${st.parent})` : `${kw} ${st.name}`;
    out.push(`${hdr} {`);
    for (const f of st.fields) {
      const vis = f.visibility !== "public" ? `${f.visibility} ` : "";
      const def = f.hasDefault ? " = ..." : "";
      out.push(`  ${vis}${f.name}: ${f.typeName}${def}`);
    }
    if (st.invariantCount > 0) {
      out.push(`  invariant (${st.invariantCount})`);
    }
    for (const m of st.methods) {
      if (m.doc) out.push(`  /// ${m.doc}`);
      out.push(`  ${m.signature}`);
    }
    out.push("}");
  }
  for (const im of data.impls) {
    out.push(`impl ${im.protocol} for ${im.targetType} { ${im.methods.join(", ")} }`);
  }
  for (const fn of data.fns) {
    if (fn.doc) out.push(`/// ${fn.doc}`);
    out.push(fn.signature);
  }
  for (const hf of data.hostFns) {
    if (hf.doc) out.push(`/// ${hf.doc}`);
    out.push(`${hf.signature}${hf.ensuresCount > 0 ? ` // ensures(${hf.ensuresCount})` : ""}`);
  }
  for (const inp of data.inputs) {
    if (inp.doc) out.push(`/// ${inp.doc}`);
    out.push(`input ${inp.name}${inp.typeName ? `: ${inp.typeName}` : ""}${inp.hasDefault ? " = ..." : ""}`);
  }
  if (data.accepts.length > 0) {
    out.push(`accepts ${data.accepts.map((a) => `${a.name}${a.params.length ? `(${a.params.join(", ")})` : ""}`).join(", ")}`);
  }
  if (data.emits.length > 0) {
    out.push(`emits ${data.emits.map((e) => `${e.name}${e.params.length ? `(${e.params.join(", ")})` : ""}`).join(", ")}`);
  }
  for (const vw of data.views) {
    if (vw.doc) out.push(`/// ${vw.doc}`);
    out.push(vw.signature);
  }
  for (const st of data.states) {
    if (st.doc) out.push(`/// ${st.doc}`);
    const prefix = st.isFinal ? "final state" : "state";
    const params = st.params.length > 0 ? `(${st.params.join(", ")})` : "";
    const triggers = [...st.events.map((ev) => `on ${ev}`), ...st.timers];
    out.push(`${prefix} ${st.name}${params}${triggers.length > 0 ? ` { ${triggers.join("; ")} }` : ""}`);
  }
  for (const fl of data.flows) {
    out.push(`flow ${fl}`);
  }

  return out.join("\n") + "\n";
}
