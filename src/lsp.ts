import { check, type CheckedProgram, type Diagnostic } from "./checker.ts";
import { parseResilient } from "./parser.ts";

export interface LspPosition {
  line: number; // 0-based
  character: number; // 0-based
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string };
}

const PIPE_VERBS = [
  { label: "where", detail: "Filter rows by predicate: where(.lines > 100)" },
  { label: "map", detail: "Transform each item: map({ path: .path })" },
  { label: "sort", detail: "Sort by key: sort(-.lines)" },
  { label: "tally", detail: "Frequency count: tally(.kind)" },
  { label: "take", detail: "Keep first N items: take(10)" },
  { label: "drop", detail: "Skip first N items: drop(5)" },
  { label: "lines", detail: "Split text into lines" },
  { label: "grep", detail: "Filter lines by regex: grep(\"TODO\")" },
  { label: "parse", detail: "Parse using a declared grammar: parse(HttpLine)" },
  { label: "trim", detail: "Trim whitespace" },
  { label: "json", detail: "Parse JSON text" },
  { label: "len", detail: "Length of list or string" },
];

const EDGE_VERBS = [
  { label: "feeds", detail: "Bounded backpressured dataflow channel (alias: >>)" },
  { label: "informs", detail: "Non-blocking fire-and-forget observation tap (alias: ~>)" },
  { label: "gates", detail: "Precondition/approval barrier blocking target until emitted" },
  { label: "cancels", detail: "Preemptive teardown running target exit blocks" },
  { label: "triggers", detail: "Spawns or wakes a dormant target machine" },
  { label: "supervises", detail: "Erlang/OTP supervision & restart link" },
  { label: "compensates", detail: "Saga rollback compensation link" },
  { label: "exchanges", detail: "Correlated bidirectional request/reply (alias: <->)" },
];

const CAPABILITIES = ["fs", "git", "web", "sh", "proc", "pty", "crypto", "llm", "flags", "telemetry"];

export class LspServer {
  private docs = new Map<string, { text: string; checked?: CheckedProgram; parseErrors: Diagnostic[] }>();
  private notifications: LspMessage[] = [];

  drainNotifications(): LspMessage[] {
    const out = [...this.notifications];
    this.notifications.length = 0;
    return out;
  }

  handleMessage(msg: LspMessage): LspMessage | null {
    const method = msg.method;
    const id = msg.id;

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          capabilities: {
            textDocumentSync: 1, // Full
            completionProvider: { triggerCharacters: [">", "|", ".", " "] },
            hoverProvider: true,
            definitionProvider: true,
            renameProvider: true,
            codeLensProvider: { resolveProvider: false },
          },
          serverInfo: { name: "statescript-lsp", version: "0.1.0" },
        },
      };
    }

    if (method === "initialized" || method === "exit") {
      return null;
    }

    if (method === "shutdown") {
      return { jsonrpc: "2.0", id, result: null };
    }

    if (method === "textDocument/didOpen") {
      const { uri, text } = msg.params.textDocument;
      this.analyze(uri, text);
      return null;
    }

    if (method === "textDocument/didChange") {
      const uri = msg.params.textDocument.uri;
      const text = msg.params.contentChanges[msg.params.contentChanges.length - 1]?.text ?? "";
      this.analyze(uri, text);
      return null;
    }

    if (method === "textDocument/completion") {
      const uri = msg.params.textDocument.uri;
      const pos: LspPosition = msg.params.position;
      return { jsonrpc: "2.0", id, result: this.complete(uri, pos) };
    }

    if (method === "textDocument/hover") {
      const uri = msg.params.textDocument.uri;
      const pos: LspPosition = msg.params.position;
      return { jsonrpc: "2.0", id, result: this.hover(uri, pos) };
    }

    if (method === "textDocument/definition") {
      const uri = msg.params.textDocument.uri;
      const pos: LspPosition = msg.params.position;
      return { jsonrpc: "2.0", id, result: this.definition(uri, pos) };
    }

    if (method === "textDocument/rename") {
      const uri = msg.params.textDocument.uri;
      const pos: LspPosition = msg.params.position;
      const newName: string = msg.params.newName;
      return { jsonrpc: "2.0", id, result: this.rename(uri, pos, newName) };
    }

    if (method === "textDocument/codeLens") {
      const uri = msg.params.textDocument.uri;
      return { jsonrpc: "2.0", id, result: this.codeLens(uri) };
    }

    if (id !== undefined) {
      return { jsonrpc: "2.0", id, result: null };
    }
    return null;
  }

  private analyze(uri: string, text: string): void {
    const parsed = parseResilient(text);
    const parseErrors: Diagnostic[] = parsed.errors.map((e) => ({
      severity: "error",
      message: e.message,
      span: e.span,
    }));

    let checked: CheckedProgram | undefined;
    let allDiags: Diagnostic[] = [...parseErrors];
    if (parseErrors.length === 0) {
      checked = check(parsed.program);
      allDiags = checked.diagnostics;
    }

    this.docs.set(uri, { text, checked, parseErrors });

    this.notifications.push({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri,
        diagnostics: allDiags.map((d) => ({
          range: spanToRange(d.span),
          severity: d.severity === "error" ? 1 : 2,
          source: "statescript",
          message: d.message,
        })),
      },
    });
  }

  private complete(uri: string, pos: LspPosition): Array<{ label: string; kind: number; detail?: string }> {
    const doc = this.docs.get(uri);
    if (!doc) return [];
    const lineText = (doc.text.split("\n")[pos.line] ?? "").slice(0, pos.character);

    // 1. After `-> ` -> suggest declared states!
    if (/->\s*[A-Za-z0-9_]*$/.test(lineText)) {
      const states = doc.checked?.manifest.states ?? [];
      return states
        .filter((s) => s.name !== "__main__")
        .map((s) => ({
          label: s.name,
          kind: 7, // Class/State
          detail: `${s.isFinal ? "final " : ""}state ${s.name}(${s.params.join(", ")})`,
        }));
    }

    // 2. After `| ` -> suggest pipe verbs!
    if (/\|\s*[A-Za-z0-9_]*$/.test(lineText)) {
      return PIPE_VERBS.map((v) => ({ label: v.label, kind: 3, detail: v.detail }));
    }

    // 3. After `use ` -> suggest capabilities!
    if (/\buse\s+([A-Za-z0-9_,\s]*)$/.test(lineText)) {
      return CAPABILITIES.map((c) => ({ label: c, kind: 9, detail: `StateScript capability '${c}'` }));
    }

    // 4. Inside a `flow` after `node.port ` -> suggest semantic edge verbs!
    if (/^\s*[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?\s+[A-Za-z]*$/.test(lineText) && doc.text.includes("flow ")) {
      return EDGE_VERBS.map((v) => ({ label: v.label, kind: 14, detail: v.detail }));
    }

    return [];
  }

  private wordAt(text: string, pos: LspPosition): string | null {
    const line = text.split("\n")[pos.line] ?? "";
    let start = pos.character;
    let end = pos.character;
    while (start > 0 && /[A-Za-z0-9_]/.test(line[start - 1])) start--;
    while (end < line.length && /[A-Za-z0-9_]/.test(line[end])) end++;
    return end > start ? line.slice(start, end) : null;
  }

  private hover(uri: string, pos: LspPosition): { contents: { kind: "markdown"; value: string } } | null {
    const doc = this.docs.get(uri);
    if (!doc?.checked) return null;
    const word = this.wordAt(doc.text, pos);
    if (!word) return null;

    const def = doc.checked.symbols.defs.find((d) => d.name === word);
    if (def) {
      return { contents: { kind: "markdown", value: `\`\`\`statescript\n${def.detail}\n\`\`\`` } };
    }
    const edge = EDGE_VERBS.find((e) => e.label === word);
    if (edge) {
      return { contents: { kind: "markdown", value: `**Edge verb \`${edge.label}\`**: ${edge.detail}` } };
    }
    return null;
  }

  private definition(uri: string, pos: LspPosition): { uri: string; range: LspRange } | null {
    const doc = this.docs.get(uri);
    if (!doc?.checked) return null;
    const word = this.wordAt(doc.text, pos);
    if (!word) return null;
    const def = doc.checked.symbols.defs.find((d) => d.name === word);
    if (!def) return null;
    return { uri, range: spanToRange(def.span) };
  }

  private rename(
    uri: string,
    pos: LspPosition,
    newName: string,
  ): { changes: Record<string, Array<{ range: LspRange; newText: string }>> } | null {
    const doc = this.docs.get(uri);
    if (!doc?.checked) return null;
    const word = this.wordAt(doc.text, pos);
    if (!word) return null;

    const edits: Array<{ range: LspRange; newText: string }> = [];
    const lines = doc.text.split("\n");
    const re = new RegExp(`\\b${word}\\b`, "g");
    lines.forEach((ln, lineIdx) => {
      let m: RegExpExecArray | null;
      while ((m = re.exec(ln)) !== null) {
        edits.push({
          range: {
            start: { line: lineIdx, character: m.index },
            end: { line: lineIdx, character: m.index + word.length },
          },
          newText: newName,
        });
      }
    });
    return edits.length > 0 ? { changes: { [uri]: edits } } : null;
  }

  private codeLens(uri: string): Array<{ range: LspRange; command: { title: string; command: string; arguments: unknown[] } }> {
    const doc = this.docs.get(uri);
    if (!doc?.checked) return [];
    const lenses: Array<{ range: LspRange; command: { title: string; command: string; arguments: unknown[] } }> = [];
    for (const def of doc.checked.symbols.defs) {
      if (def.kind === "flow" || def.kind === "protocol" || def.kind === "machine") {
        const range = spanToRange(def.span);
        lenses.push(
          { range, command: { title: "▶ Run", command: "statescript.run", arguments: [uri, def.name] } },
          { range, command: { title: "🗺 Diagram", command: "statescript.diagram", arguments: [uri, def.name] } },
          { range, command: { title: "🧪 Sim", command: "statescript.sim", arguments: [uri, def.name] } },
        );
      }
    }
    return lenses;
  }
}

function spanToRange(span?: { line: number; col: number; endLine?: number; endCol?: number }): LspRange {
  const sLine = Math.max(0, (span?.line ?? 1) - 1);
  const sCol = Math.max(0, (span?.col ?? 1) - 1);
  const eLine = Math.max(sLine, (span?.endLine ?? span?.line ?? 1) - 1);
  const eCol = Math.max(sCol + 1, (span?.endCol ?? (span?.col ?? 1) + 1) - 1);
  return {
    start: { line: sLine, character: sCol },
    end: { line: eLine, character: eCol },
  };
}

export function encodeLspFrame(msg: LspMessage): Buffer {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8"), body]);
}

export function startStdioLsp(): void {
  const server = new LspServer();
  let buf = Buffer.alloc(0);

  const send = (m: LspMessage) => {
    process.stdout.write(encodeLspFrame(m));
  };

  process.stdin.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = buf.slice(0, headerEnd).toString("utf8");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) break;
      const len = Number(m[1]);
      const total = headerEnd + 4 + len;
      if (buf.length < total) break;
      const body = buf.slice(headerEnd + 4, total).toString("utf8");
      buf = buf.slice(total);

      const req = JSON.parse(body) as LspMessage;
      const resp = server.handleMessage(req);
      for (const note of server.drainNotifications()) send(note);
      if (resp) send(resp);
      if (req.method === "exit") process.exit(0);
    }
  });
}
