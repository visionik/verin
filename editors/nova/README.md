# StateScript for Panic Nova (macOS)

Syntax highlighting, Symbols sidebar, embedded `<<<ts>>>`/`<<<sh>>>`/`<<<py>>>`/`<<<json>>>` subsyntax highlighting, and live LSP diagnostics/completions for `.st` files in **Nova**.

## Install on Your Mac

### Option A: Double-Click
1. Clone/pull `visionik/statescript` on your Mac.
2. In Finder, double-click **`editors/nova/StateScript.novaextension`**. Nova will install and activate it automatically.

### Option B: Symlink (auto-updates on `git pull`)
```bash
ln -s ~/projects/statescript/editors/nova/StateScript.novaextension \
  ~/Library/Application\ Support/Nova/Extensions/StateScript.novaextension
```

## Enable Live LSP (Optional)
- If you open the `statescript` repo itself in Nova, the extension auto-detects `src/cli.ts` and starts `statescript lsp` using `/opt/homebrew/bin/node` (Node 22+).
- For other projects, open **Nova → Extensions → StateScript → Preferences** and set:
  - **Node.js 22+ Executable Path** (e.g. `/opt/homebrew/bin/node`)
  - **StateScript CLI Path** (e.g. `/Users/<you>/projects/statescript/src/cli.ts`)
