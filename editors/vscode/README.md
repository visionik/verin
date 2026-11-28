# Verin for VS Code & Cursor

Zero-dependency TextMate syntax highlighting and Language Server (LSP) client for **Verin** (`.verin` / `.st`).

## Features
- Full syntax highlighting for Verin v0.6 (`state`, `machine`, `protocol`, `flow`, `policy`/`under`, `transact`/`unwind`, `invariant`/`eventually`, `struct`/`enum`/`soa`, `match target`, inline `wasm`, raw `<<<tag ... tag>>>` blocks, and argv-safe `` $`...` `` shell templates).
- Live diagnostics, completions, and hover powered by `verin lsp` over stdio (zero npm dependencies inside the extension).

## Local Install
Symlink or copy this folder into your VS Code / Cursor extensions directory:

```bash
ln -s "$PWD/editors/vscode" "$HOME/.vscode/extensions/visionik.verin-lang-0.1.0"
# or for Cursor:
ln -s "$PWD/editors/vscode" "$HOME/.cursor/extensions/visionik.verin-lang-0.1.0"
```

Then reload the window. If `verin` is not on your `PATH`, open the Verin repository or set `verin.cliPath` in Settings to `/path/to/verin/src/cli.ts`.
