/// Port of browserify/path-browserify (MIT License) — POSIX Path Manipulation Library (v0.6 S2).
/// Upstream: https://github.com/browserify/path-browserify/blob/master/index.js
///
/// Backed directly by StateScript's native pure `path.*` (`path.norm`, `path.dir`, `path.base`, `path.ext`).

fn normalize_posix(raw: str): str {
  if raw == "" { return "." }
  trailing = raw.len > 1 && raw.ends("/")
  n = path.norm(raw)
  if !trailing { return n }
  if n == "/" { return "/" }
  return n + "/"
}

fn join_posix(parts: list): str {
  out = str.builder(cap: 64)
  any = false
  for p in parts {
    s = str(p)
    if s != "" {
      if any { out.push("/") }
      out.push(s)
      any = true
    }
  }
  if !any { return "." }
  return normalize_posix(out.str())
}

fn basename_posix(p: str, ext: str): str {
  if p == "" { return "" }
  base = path.base(p)
  if base == "/" { return "" }
  if ext != "" && base.len > ext.len && base.ends(ext) {
    return base.slice(0, base.len - ext.len)
  }
  return base
}

view normalize(p: str): str = normalize_posix(p)
view join(parts: list): str = join_posix(parts)
view dirname(p: str): str = p == "" ? "." : path.dir(p)
view basename(p: str, ext: str): str = basename_posix(p, ext)
view extname(p: str): str = path.ext(p)
view is_absolute(p: str): bool = p.starts("/")

state ready {
  on resolve_path(p: str) -> done(normalize_posix(p))
}

final state done(normalized)
