/// Port of browserify/path-browserify (MIT License) — POSIX Path Manipulation Library.
/// Upstream: https://github.com/browserify/path-browserify/blob/master/index.js
///
/// Implements `normalize`, `join`, `dirname`, `basename`, `extname`, and `is_absolute`
/// cleanly in ~100 lines with deterministic segment stack normalization.

fn normalize_posix(raw: str): str {
  if raw == "" { return "." }
  is_abs = raw.starts("/")
  trailing = raw.len > 1 && raw.ends("/")
  parts = raw.split("/")
  stack = []

  for seg in parts {
    if seg == "" || seg == "." {
      // skip empty / self segments
    } else if seg == ".." {
      if stack.len > 0 && stack[stack.len - 1] != ".." {
        next_s = []
        for i in 0..(stack.len - 1) { next_s = [...next_s, stack[i]] }
        stack = next_s
      } else if !is_abs {
        stack = [...stack, ".."]
      }
    } else {
      stack = [...stack, seg]
    }
  }

  joined = stack.join("/")
  if is_abs {
    if joined == "" { return "/" }
    return trailing ? "/" + joined + "/" : "/" + joined
  }
  if joined == "" { return trailing ? "./" : "." }
  return trailing ? joined + "/" : joined
}

fn join_posix(parts: list): str {
  non_empty = []
  for p in parts {
    s = str(p)
    if s != "" { non_empty = [...non_empty, s] }
  }
  if non_empty.len == 0 { return "." }
  return normalize_posix(non_empty.join("/"))
}

fn last_slash(s: str, limit: int): int {
  idx = -1
  for i in 0..limit {
    if s.slice(i, i + 1) == "/" { idx = i }
  }
  return idx
}

fn dirname_posix(p: str): str {
  if p == "" { return "." }
  end = p.len
  for _k in 0..p.len {
    if end <= 1 || p.slice(end - 1, end) != "/" { break }
    end -= 1
  }
  ls = last_slash(p, end)
  if ls < 0 { return "." }
  if ls == 0 { return "/" }
  d_end = ls
  for _k in 0..ls {
    if d_end <= 1 || p.slice(d_end - 1, d_end) != "/" { break }
    d_end -= 1
  }
  return p.slice(0, d_end)
}

fn basename_posix(p: str, ext: str): str {
  if p == "" { return "" }
  end = p.len
  for _k in 0..p.len {
    if end <= 0 || p.slice(end - 1, end) != "/" { break }
    end -= 1
  }
  if end == 0 { return "" }
  ls = last_slash(p, end)
  base = p.slice(ls + 1, end)
  if ext != "" && base.len > ext.len && base.ends(ext) {
    return base.slice(0, base.len - ext.len)
  }
  return base
}

fn extname_posix(p: str): str {
  base = basename_posix(p, "")
  if base == "" || base == "." || base == ".." { return "" }
  dot = -1
  for i in 0..base.len {
    if base.slice(i, i + 1) == "." { dot = i }
  }
  if dot <= 0 { return "" }
  return base.slice(dot)
}

view normalize(p: str): str = normalize_posix(p)
view join(parts: list): str = join_posix(parts)
view dirname(p: str): str = dirname_posix(p)
view basename(p: str, ext: str): str = basename_posix(p, ext)
view extname(p: str): str = extname_posix(p)
view is_absolute(p: str): bool = p.starts("/")

state ready {
  on resolve_path(p: str) -> done(normalize_posix(p))
}

final state done(normalized)
