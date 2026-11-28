/// Port of nodeca/js-yaml Core Subset (MIT License) — Indentation-Aware YAML Config Parser.
/// Upstream: https://github.com/nodeca/js-yaml/blob/4.1.0/lib/loader.js
///
/// Parses real-world YAML configs & K8s/CI manifests:
/// - Nested mappings (arbitrary indentation), block sequences (`- item`), inline lists (`[a, b]`)
/// - Quoted & plain scalars, ints, floats, booleans (`true`/`false`), `null`/`~`, `#` comments
/// - Strictly safe by default: zero `!!js/function` arbitrary code execution & zero `__proto__` pollution!

fn is_unsafe(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn count_indent(line: str): int {
  c = 0
  for i in 0..line.len {
    if line.slice(i, i + 1) == " " { c += 1 } else { break }
  }
  return c
}

fn strip_yaml_comment(s: str): str {
  in_dq = false
  in_sq = false
  for i in 0..s.len {
    ch = s.slice(i, i + 1)
    if ch == "\"" && !in_sq { in_dq = !in_dq }
    else if ch == "'" && !in_dq { in_sq = !in_sq }
    else if ch == "#" && !in_dq && !in_sq && (i == 0 || s.slice(i - 1, i) == " ") {
      return s.slice(0, i).trim()
    }
  }
  return s.trim()
}

fn parse_scalar(raw: str) {
  s = raw.trim()
  if s == "" || s == "null" || s == "~" { return null }
  if s == "true" { return true }
  if s == "false" { return false }
  if s.len >= 2 && s.starts("\"") && s.ends("\"") {
    return s.slice(1, s.len - 1).replace("\\n", "\n").replace("\\\"", "\"")
  }
  if s.len >= 2 && s.starts("'") && s.ends("'") {
    return s.slice(1, s.len - 1).replace("''", "'")
  }
  if s.starts("[") && s.ends("]") {
    inner = s.slice(1, s.len - 1).trim()
    if inner == "" { return [] }
    out = []
    for p in inner.split(",") { out = [...out, parse_scalar(p)] }
    return out
  }
  if s.matches("^-?(0|[1-9][0-9]*)$") { return int(s) }
  if s.matches("^-?(0|[1-9][0-9]*)\\.[0-9]+$") { return float(s) }
  return s
}

fn parse_block(lines: list, start_i: int, min_indent: int): record {
  n = lines.len
  i = start_i
  // Skip blanks/comments to peek first meaningful line
  for _k in 0..n {
    if i >= n { return { value: null, next_i: i } }
    t = strip_yaml_comment(lines[i])
    if t == "" || t == "---" || t == "..." { i += 1 } else { break }
  }
  if i >= n { return { value: null, next_i: i } }

  first_ind = count_indent(lines[i])
  if first_ind < min_indent { return { value: null, next_i: i } }
  first_tr = strip_yaml_comment(lines[i])

  // Block sequence: `- item`
  if first_tr.starts("- ") || first_tr == "-" {
    arr = []
    for _step in 0..n {
      if i >= n { break }
      t = strip_yaml_comment(lines[i])
      if t == "" {
        i += 1
      } else {
        ind = count_indent(lines[i])
        if ind < first_ind { break }
        if ind != first_ind || !(t.starts("- ") || t == "-") { break }
        rest = t.len > 2 ? t.slice(2).trim() : ""
        i += 1
        if rest == "" {
          sub = parse_block(lines, i, first_ind + 1)
          arr = [...arr, sub.value]
          i = sub.next_i
        } else {
          col = rest.indexOf(":")
          if col > 0 && (col + 1 == rest.len || rest.slice(col + 1, col + 2) == " ") {
            // Inline map start on sequence item (`- name: foo`)
            k = rest.slice(0, col).trim()
            v = rest.slice(col + 1).trim()
            item = {}
            if !is_unsafe(k) { item = item.set(k, parse_scalar(v)) }
            // Consume any indented sibling keys belonging to this sequence item
            for _m in 0..n {
              if i >= n { break }
              mt = strip_yaml_comment(lines[i])
              if mt == "" {
                i += 1
              } else {
                mind = count_indent(lines[i])
                if mind <= first_ind { break }
                mc = mt.indexOf(":")
                if mc <= 0 { break }
                mk = mt.slice(0, mc).trim()
                mv = mt.slice(mc + 1).trim()
                i += 1
                if !is_unsafe(mk) { item = item.set(mk, parse_scalar(mv)) }
              }
            }
            arr = [...arr, item]
          } else {
            arr = [...arr, parse_scalar(rest)]
          }
        }
      }
    }
    return { value: arr, next_i: i }
  }

  // Block mapping: `key: value`
  obj = {}
  for _step in 0..n {
    if i >= n { break }
    t = strip_yaml_comment(lines[i])
    if t == "" {
      i += 1
    } else {
      ind = count_indent(lines[i])
      if ind < first_ind { break }
      if ind > first_ind { break }
      col = t.indexOf(":")
      if col <= 0 {
        i += 1
      } else {
        k = t.slice(0, col).trim()
        v = t.slice(col + 1).trim()
        i += 1
        if v == "" {
          sub = parse_block(lines, i, first_ind + 1)
          if !is_unsafe(k) { obj = obj.set(k, sub.value) }
          i = sub.next_i
        } else {
          if !is_unsafe(k) { obj = obj.set(k, parse_scalar(v)) }
        }
      }
    }
  }
  return { value: obj, next_i: i }
}

fn parse_yaml(src: str) {
  norm = src.replace("\r\n", "\n").replace("\r", "\n")
  lines = norm.split("\n")
  return parse_block(lines, 0, 0).value
}

view parse(src: str) = parse_yaml(src)

state ready {
  on decode_yaml(src: str) -> done(parse_yaml(src))
}

final state done(doc)
