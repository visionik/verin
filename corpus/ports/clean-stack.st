/// Port of sindresorhus/clean-stack (MIT License) — Zero-RegExp V8/Node Stack Trace Cleaner.
/// Upstream: https://github.com/sindresorhus/clean-stack/blob/main/index.js
///
/// Strips Node.js internal frames (`node:...`, `internal/...`, `native`, Electron ASAR),
/// normalizes Windows backslashes, removes empty lines, and strips `base_path` prefixes
/// without dynamic `new RegExp(...)` compilation!

fn extract_frame_path(line: str): str {
  at_idx = line.indexOf(" at ")
  if at_idx < 0 { return "" }
  rest = line.slice(at_idx + 4, line.len).trim()
  lp = rest.indexOf("(")
  if lp >= 0 {
    rp = rest.indexOf(")")
    return rp > lp ? rest.slice(lp + 1, rp) : rest.slice(lp + 1, rest.len)
  }
  return rest
}

fn is_internal_frame(p: str): bool {
  if p == "" { return false }
  if p == "native" || p.starts("node:") || p.starts("internal/") { return true }
  if p.has("electron.asar") || p.has("default_app.asar") { return true }
  if p.has("node_modules/babel-polyfill/") || p.has("node_modules/pirates/") { return true }
  return false
}

fn clean_trace(stack: str, base_path: str): str {
  norm = stack.replace("\\", "/")
  bp = base_path.replace("\\", "/")
  if bp != "" && !bp.ends("/") { bp = bp + "/" }
  out = []
  for line in norm.split("\n") {
    if line.trim() == "" { continue }
    fp = extract_frame_path(line)
    if is_internal_frame(fp) { continue }
    cleaned = line
    if bp != "" {
      cleaned = cleaned.replace("file://" + bp, "").replace(bp, "")
    }
    out = [...out, cleaned]
  }
  return out.join("\n")
}

view clean(stack: str, base_path: str = ""): str = clean_trace(stack, base_path)

state ready {
  on filter(stack: str, base_path: str) -> done(clean_trace(stack, base_path))
}

final state done(trace)
