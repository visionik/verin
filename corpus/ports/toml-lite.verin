/// Port of iarna/iarna-toml (ISC License) — TOML v1.0 Config Parser.
/// Upstream: https://github.com/iarna/iarna-toml/blob/latest/lib/toml-parser.js
///
/// Supports tables (`[server]`, `[a.b]`), arrays of tables (`[[products]]`),
/// basic & literal strings, ints (with `_` separators), floats, booleans,
/// inline arrays (`[1, 2, 3]`), inline tables (`{ a = 1, b = "x" }`), and `#` comments.
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Compresses 1,200+ SLOC stateful parser into ~155 SLOC of clean, prototype-safe code.
/// 2. Rejects `__proto__`/`constructor`/`prototype` table and key injection.

fn is_unsafe(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn strip_comment(line: str): str {
  in_dq = false
  in_sq = false
  n = line.len
  for i in 0..n {
    ch = line.slice(i, i + 1)
    if ch == "\"" && !in_sq {
      if i == 0 || line.slice(i - 1, i) != "\\" { in_dq = !in_dq }
    } else if ch == "'" && !in_dq {
      in_sq = !in_sq
    } else if ch == "#" && !in_dq && !in_sq {
      return line.slice(0, i).trim()
    }
  }
  return line.trim()
}

fn split_csv_top(s: str): list {
  out = []
  n = s.len
  depth = 0
  in_dq = false
  in_sq = false
  start = 0
  for i in 0..n {
    ch = s.slice(i, i + 1)
    if ch == "\"" && !in_sq && (i == 0 || s.slice(i - 1, i) != "\\") { in_dq = !in_dq }
    else if ch == "'" && !in_dq { in_sq = !in_sq }
    else if !in_dq && !in_sq {
      if ch == "[" || ch == "{" { depth += 1 }
      else if (ch == "]" || ch == "}") && depth > 0 { depth -= 1 }
      else if ch == "," && depth == 0 {
        part = s.slice(start, i).trim()
        if part != "" { out = [...out, part] }
        start = i + 1
      }
    }
  }
  tail = s.slice(start).trim()
  if tail != "" { out = [...out, tail] }
  return out
}

fn unescape_basic(s: str): str {
  if !s.has("\\") { return s }
  return s.replace("\\n", "\n").replace("\\r", "\r").replace("\\t", "\t").replace("\\\"", "\"").replace("\\\\", "\\")
}

fn parse_val(raw: str) {
  s = raw.trim()
  if s == "true" { return true }
  if s == "false" { return false }
  if s.len >= 2 && s.starts("\"") && s.ends("\"") {
    return unescape_basic(s.slice(1, s.len - 1))
  }
  if s.len >= 2 && s.starts("'") && s.ends("'") {
    return s.slice(1, s.len - 1)
  }
  if s.starts("[") && s.ends("]") {
    inner = s.slice(1, s.len - 1).trim()
    if inner == "" { return [] }
    items = split_csv_top(inner)
    out = []
    for it in items { out = [...out, parse_val(it)] }
    return out
  }
  if s.starts("{") && s.ends("}") {
    inner = s.slice(1, s.len - 1).trim()
    obj = {}
    if inner == "" { return obj }
    pairs = split_csv_top(inner)
    for pair in pairs {
      eq = pair.indexOf("=")
      if eq > 0 {
        k = pair.slice(0, eq).trim()
        if k.len >= 2 && (k.starts("\"") || k.starts("'")) { k = k.slice(1, k.len - 1) }
        if !is_unsafe(k) { obj = obj.set(k, parse_val(pair.slice(eq + 1))) }
      }
    }
    return obj
  }
  clean_num = s.replace("_", "")
  if clean_num.matches("^[+-]?[0-9]+$") { return int(clean_num) }
  if clean_num.matches("^[+-]?[0-9]+\\.[0-9]+$") { return float(clean_num) }
  return s
}

fn set_nested(root: record, path: list, idx: int, key: str, val): record {
  if is_unsafe(key) { return root }
  if idx >= path.len { return root.set(key, val) }
  seg = path[idx]
  if is_unsafe(seg) { return root }
  cur = root.has(seg) ? root[seg] : {}
  if json.encode(cur).starts("[") {
    // Array of tables: update last element
    if cur.len == 0 { cur = [{}] }
    last_i = cur.len - 1
    updated = set_nested(cur[last_i], path, idx + 1, key, val)
    nl = []
    for i in 0..cur.len { nl = [...nl, i == last_i ? updated : cur[i]] }
    return root.set(seg, nl)
  }
  return root.set(seg, set_nested(cur, path, idx + 1, key, val))
}

fn ensure_table(root: record, path: list, idx: int, is_array: bool): record {
  if idx >= path.len { return root }
  seg = path[idx]
  if is_unsafe(seg) { return root }
  is_last = idx + 1 == path.len
  if is_last && is_array {
    arr = root.has(seg) && json.encode(root[seg]).starts("[") ? root[seg] : []
    return root.set(seg, [...arr, {}])
  }
  cur = root.has(seg) ? root[seg] : {}
  if json.encode(cur).starts("[") {
    if cur.len == 0 { cur = [{}] }
    last_i = cur.len - 1
    updated = ensure_table(cur[last_i], path, idx + 1, is_array)
    nl = []
    for i in 0..cur.len { nl = [...nl, i == last_i ? updated : cur[i]] }
    return root.set(seg, nl)
  }
  return root.set(seg, ensure_table(cur, path, idx + 1, is_array))
}

fn parse_toml(src: str): record {
  norm = src.replace("\r\n", "\n").replace("\r", "\n")
  lines = norm.split("\n")
  root = {}
  cur_path = []

  for raw in lines {
    line = strip_comment(raw)
    if line == "" {
      // skip blank/comment
    } else if line.starts("[[") && line.ends("]]") {
      tname = line.slice(2, line.len - 2).trim()
      cur_path = tname.split(".")
      root = ensure_table(root, cur_path, 0, true)
    } else if line.starts("[") && line.ends("]") {
      tname = line.slice(1, line.len - 1).trim()
      cur_path = tname.split(".")
      root = ensure_table(root, cur_path, 0, false)
    } else {
      eq = line.indexOf("=")
      if eq > 0 {
        k_raw = line.slice(0, eq).trim()
        v_raw = line.slice(eq + 1).trim()
        val = parse_val(v_raw)
        if k_raw.has(".") && !k_raw.starts("\"") && !k_raw.starts("'") {
          kparts = k_raw.split(".")
          sub_path = cur_path
          for i in 0..(kparts.len - 1) { sub_path = [...sub_path, kparts[i].trim()] }
          root = set_nested(root, sub_path, 0, kparts[kparts.len - 1].trim(), val)
        } else {
          k = k_raw.len >= 2 && (k_raw.starts("\"") || k_raw.starts("'")) ? k_raw.slice(1, k_raw.len - 1) : k_raw
          root = set_nested(root, cur_path, 0, k, val)
        }
      }
    }
  }
  return root
}

view parse(src: str): record = parse_toml(src)

state ready {
  on decode_toml(src: str) -> done(parse_toml(src))
}

final state done(config)
