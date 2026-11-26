# StateScript for Panic Nova (macOS)

Syntax highlighting, Symbols sidebar, embedded `<<<ts>>>`/`<<<sh>>>`/`<<<py>>>`/`<<<json>>>` subsyntax highlighting, and live LSP diagnostics/completions for `.st` files in **Nova**.

## Install on Your Mac

### Option A: Activate as Local Extension (Recommended for Dev)
1. Enable **Nova → Settings → General → Extension Development**.
2. Open the extension bundle in Nova:
   ```bash
   open -a Nova ~/projects/statescript/editors/nova/StateScript.novaextension
   ```
3. In Nova's menu bar, click **Extensions → Activate Project as Extension**.

### Option B: Copy Into Nova's Extensions Folder (Note: use `cp -R`, not symlink!)
```bash
rm -rf ~/Library/Application\ Support/Nova/Extensions/StateScript.novaextension
cp -R ~/projects/statescript/editors/nova/StateScript.novaextension \
  ~/Library/Application\ Support/Nova/Extensions/StateScript.novaextension
```
Then **quit and relaunch Nova** (`Cmd+Q`, reopen).

## Verify It Loaded
- Open any `.st` file (e.g. `examples/09-documented-workflow.st`) and check the bottom-right syntax selector says **StateScript**.
- If there are any issues, open **Extensions → Show Extension Console** in Nova to see load messages.
