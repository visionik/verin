/// Port of sindresorhus/dot-prop (MIT License) — Prototype-Safe Escaped Dot-Path Object Accessor.
/// Upstream: https://github.com/sindresorhus/dot-prop/blob/main/index.js
///
/// Pure immutable dot-path accessor supporting escaped `\.` literal dots:
/// - `get_path(obj, path, default_val)`: traverses nested records & numeric list indices cleanly
/// - `has_path(obj, path)`: checks exact path existence
/// - `set_path(obj, path, val)`: copy-on-write immutable nested update
/// - Blocks `__proto__`/`constructor`/`prototype` at EVERY segment (immune to prototype pollution).

fn is_unsafe_seg(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn split_dot_path(path: str): list {
  if path == "" { return [] }
  if !path.has("\\") && !path.has("[") {
    raw = path.split(".")
    out = []
    for seg in raw {
      if is_unsafe_seg(seg) { return [] }
      out = [...out, { kind: "key", key: seg, idx: -1 }]
    }
    return out
  }
  out = []
  cur = ""
  mode = 0
  n = path.len
  i = 0
  for _k in 0..n {
    if i >= n { break }
    ch = path.slice(i, i + 1)
    if mode == 1 {
      if ch == "]" {
        if cur == "" { return [] }
        out = [...out, { kind: "idx", key: "", idx: int(cur) }]
        cur = ""
        mode = 2
      } else {
        if ch < "0" || ch > "9" { return [] }
        cur = cur + ch
      }
      i += 1
    } else if ch == "\\" && i + 1 < n {
      nx = path.slice(i + 1, i + 2)
      if nx == "." || nx == "[" || nx == "\\" {
        cur = cur + nx
        mode = 0
        i += 2
      } else {
        cur = cur + ch
        mode = 0
        i += 1
      }
    } else if ch == "." {
      if mode == 2 {
        mode = 0
      } else {
        if is_unsafe_seg(cur) { return [] }
        out = [...out, { kind: "key", key: cur, idx: -1 }]
        cur = ""
      }
      i += 1
    } else if ch == "[" {
      if mode == 0 && cur != "" {
        if is_unsafe_seg(cur) { return [] }
        out = [...out, { kind: "key", key: cur, idx: -1 }]
        cur = ""
      }
      mode = 1
      i += 1
    } else {
      cur = cur + ch
      mode = 0
      i += 1
    }
  }
  if mode == 1 { return [] }
  if mode == 0 {
    if is_unsafe_seg(cur) { return [] }
    out = [...out, { kind: "key", key: cur, idx: -1 }]
  }
  return out
}

fn get_by_path(obj, path: str, fallback) {
  segs = split_dot_path(path)
  if segs.len == 0 { return fallback }
  cur = obj
  for seg in segs {
    if cur == null { return fallback }
    if seg.kind == "idx" {
      idx = seg.idx
      if idx < 0 || idx >= cur.len { return fallback }
      cur = cur[idx]
    } else {
      k = seg.key
      if !cur.has(k) { return fallback }
      cur = cur[k]
    }
  }
  return cur
}

fn has_by_path(obj, path: str): bool {
  segs = split_dot_path(path)
  if segs.len == 0 { return false }
  cur = obj
  for seg in segs {
    if cur == null { return false }
    if seg.kind == "idx" {
      idx = seg.idx
      if idx < 0 || idx >= cur.len { return false }
      cur = cur[idx]
    } else {
      k = seg.key
      if !cur.has(k) { return false }
      cur = cur[k]
    }
  }
  return true
}

fn set_rec(obj: record, segs: list, idx: int, val): record {
  seg = segs[idx]
  k = seg.key
  if seg.kind != "key" || is_unsafe_seg(k) { return obj }
  if idx == segs.len - 1 { return obj.set(k, val) }
  child = obj.has(k) && obj[k] != null ? obj[k] : {}
  return obj.set(k, set_rec(child, segs, idx + 1, val))
}

fn set_by_path(obj: record, path: str, val): record {
  segs = split_dot_path(path)
  if segs.len == 0 { return obj }
  return set_rec(obj, segs, 0, val)
}

view get_path(obj, path: str, fallback = null) = get_by_path(obj, path, fallback)
view has_path(obj, path: str): bool = has_by_path(obj, path)
view set_path(obj: record, path: str, val): record = set_by_path(obj, path, val)

state ready {
  on lookup(obj, path: str) -> done(get_by_path(obj, path, null))
}

final state done(value)
