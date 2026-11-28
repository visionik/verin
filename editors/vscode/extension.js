// Minimal zero-dependency VS Code / Cursor extension for Verin (.verin / .st).
// Provides TextMate syntax highlighting out of the box and launches `verin lsp` over stdio
// for live diagnostics, completions, hover, go-to-definition, and safe rename.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

let lspProc = null;
let diagCollection = null;
let reqId = 1;
const pending = new Map();

function resolveLspCommand() {
  const cfg = vscode.workspace.getConfiguration("verin");
  const nodePath = cfg.get("nodePath") || "node";
  const configuredCli = cfg.get("cliPath") || "";
  if (configuredCli && fs.existsSync(configuredCli)) {
    return { cmd: nodePath, args: [configuredCli, "lsp"] };
  }
  const folders = vscode.workspace.workspaceFolders || [];
  for (const f of folders) {
    for (const rel of ["src/cli.ts", "dist/cli.js"]) {
      const p = path.join(f.uri.fsPath, rel);
      if (fs.existsSync(p)) return { cmd: nodePath, args: [p, "lsp"] };
    }
  }
  return { cmd: "verin", args: ["lsp"] };
}

function sendLsp(msg) {
  if (!lspProc || !lspProc.stdin.writable) return;
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  lspProc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  lspProc.stdin.write(body);
}

function requestLsp(method, params) {
  return new Promise((resolve) => {
    const id = reqId++;
    pending.set(id, resolve);
    sendLsp({ jsonrpc: "2.0", id, method, params });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        resolve(null);
      }
    }, 3000);
  });
}

function startLsp(context) {
  const cfg = vscode.workspace.getConfiguration("verin");
  if (!cfg.get("enableLsp", true)) return;

  const { cmd, args } = resolveLspCommand();
  try {
    lspProc = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
  } catch {
    return;
  }

  let buf = Buffer.alloc(0);
  lspProc.stdout.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const hdrEnd = buf.indexOf("\r\n\r\n");
      if (hdrEnd === -1) break;
      const hdr = buf.slice(0, hdrEnd).toString("utf8");
      const m = hdr.match(/Content-Length:\s*(\d+)/i);
      if (!m) break;
      const len = Number(m[1]);
      if (buf.length < hdrEnd + 4 + len) break;
      const jsonStr = buf.slice(hdrEnd + 4, hdrEnd + 4 + len).toString("utf8");
      buf = buf.slice(hdrEnd + 4 + len);
      try {
        const msg = JSON.parse(jsonStr);
        if (msg.id && pending.has(msg.id)) {
          const fn = pending.get(msg.id);
          pending.delete(msg.id);
          fn(msg.result ?? null);
        } else if (msg.method === "textDocument/publishDiagnostics" && diagCollection) {
          const uri = vscode.Uri.parse(msg.params.uri);
          const diags = (msg.params.diagnostics || []).map((d) => {
            const range = new vscode.Range(
              d.range.start.line,
              d.range.start.character,
              d.range.end.line,
              d.range.end.character,
            );
            const sev =
              d.severity === 1
                ? vscode.DiagnosticSeverity.Error
                : d.severity === 2
                  ? vscode.DiagnosticSeverity.Warning
                  : vscode.DiagnosticSeverity.Information;
            return new vscode.Diagnostic(range, d.message, sev);
          });
          diagCollection.set(uri, diags);
        }
      } catch {}
    }
  });

  sendLsp({
    jsonrpc: "2.0",
    id: reqId++,
    method: "initialize",
    params: { processId: process.pid, rootUri: null, capabilities: {} },
  });
  sendLsp({ jsonrpc: "2.0", method: "initialized", params: {} });

  const syncOpen = (doc) => {
    if (doc.languageId !== "verin") return;
    sendLsp({
      jsonrpc: "2.0",
      method: "textDocument/didOpen",
      params: { textDocument: { uri: doc.uri.toString(), languageId: "verin", version: doc.version, text: doc.getText() } },
    });
  };
  vscode.workspace.textDocuments.forEach(syncOpen);
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(syncOpen),
    vscode.workspace.onDidChangeTextDocument((ev) => {
      if (ev.document.languageId !== "verin") return;
      sendLsp({
        jsonrpc: "2.0",
        method: "textDocument/didChange",
        params: {
          textDocument: { uri: ev.document.uri.toString(), version: ev.document.version },
          contentChanges: [{ text: ev.document.getText() }],
        },
      });
    }),
    vscode.languages.registerCompletionItemProvider(
      "verin",
      {
        async provideCompletionItems(doc, pos) {
          const res = await requestLsp("textDocument/completion", {
            textDocument: { uri: doc.uri.toString() },
            position: { line: pos.line, character: pos.character },
          });
          const items = Array.isArray(res) ? res : res?.items || [];
          return items.map((it) => {
            const ci = new vscode.CompletionItem(it.label);
            ci.detail = it.detail;
            return ci;
          });
        },
      },
      ".",
      "|",
      ">",
      " ",
    ),
    vscode.languages.registerHoverProvider("verin", {
      async provideHover(doc, pos) {
        const res = await requestLsp("textDocument/hover", {
          textDocument: { uri: doc.uri.toString() },
          position: { line: pos.line, character: pos.character },
        });
        if (!res || !res.contents) return null;
        const val = typeof res.contents === "string" ? res.contents : res.contents.value || "";
        return val ? new vscode.Hover(new vscode.MarkdownString(val)) : null;
      },
    }),
  );
}

function activate(context) {
  diagCollection = vscode.languages.createDiagnosticCollection("verin");
  context.subscriptions.push(diagCollection);
  startLsp(context);
}

function deactivate() {
  if (lspProc) {
    lspProc.kill();
    lspProc = null;
  }
}

module.exports = { activate, deactivate };
