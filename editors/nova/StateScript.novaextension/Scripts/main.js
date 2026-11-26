let client = null;

function startClient() {
  stopClient();

  if (!nova.config.get("statescript.enableLsp", "boolean")) {
    return;
  }

  const nodePath = nova.config.get("statescript.nodePath", "string") || "/opt/homebrew/bin/node";
  const cliPath = resolveCliPath();
  if (!cliPath) {
    console.info("StateScript LSP: set 'statescript.cliPath' in Extension Preferences (or open the statescript repo) to enable live diagnostics.");
    return;
  }

  const serverOptions = {
    path: nodePath,
    args: [cliPath, "lsp"],
  };

  const clientOptions = {
    syntaxes: ["statescript"],
  };

  try {
    client = new LanguageClient(
      "statescript-lsp",
      "StateScript Language Server",
      serverOptions,
      clientOptions
    );
    client.start();
    nova.subscriptions.add(client);
    console.info("StateScript LSP started:", cliPath);
  } catch (err) {
    console.error("Failed to start StateScript LSP:", err);
  }
}

function resolveCliPath() {
  const configured = nova.config.get("statescript.cliPath", "string");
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
  nova.config.onDidChange("statescript.enableLsp", startClient);
  nova.config.onDidChange("statescript.nodePath", startClient);
  nova.config.onDidChange("statescript.cliPath", startClient);
};

exports.deactivate = function () {
  stopClient();
};
