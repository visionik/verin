let client = null;

function startClient() {
  stopClient();

  if (!nova.config.get("verin.enableLsp", "boolean")) {
    return;
  }

  const nodePath = nova.config.get("verin.nodePath", "string") || "/opt/homebrew/bin/node";
  const cliPath = resolveCliPath();
  if (!cliPath) {
    console.info("Verin LSP: set 'verin.cliPath' in Extension Preferences (or open the verin repo) to enable live diagnostics.");
    return;
  }

  const serverOptions = {
    path: nodePath,
    args: [cliPath, "lsp"],
  };

  const clientOptions = {
    syntaxes: ["verin"],
  };

  try {
    client = new LanguageClient(
      "verin-lsp",
      "Verin Language Server",
      serverOptions,
      clientOptions
    );
    client.start();
    nova.subscriptions.add(client);
    console.info("Verin LSP started:", cliPath);
  } catch (err) {
    console.error("Failed to start Verin LSP:", err);
  }
}

function resolveCliPath() {
  const configured = nova.config.get("verin.cliPath", "string");
  if (configured && nova.fs.stat(configured)) {
    return configured;
  }
  if (nova.workspace && nova.workspace.path) {
    const candidate = nova.path.join(nova.workspace.path, "src", "cli.ts");
    if (nova.fs.stat(candidate)) {
      return candidate;
    }
  }
  return null;
}

function stopClient() {
  if (client) {
    client.stop();
    client = null;
  }
}

exports.activate = function () {
  startClient();
  nova.config.onDidChange("verin.enableLsp", startClient);
  nova.config.onDidChange("verin.nodePath", startClient);
  nova.config.onDidChange("verin.cliPath", startClient);
};

exports.deactivate = function () {
  stopClient();
};
