/// Port of npm/ini (ISC License) — INI Parser & Serializer.
/// Upstream: https://github.com/npm/ini/blob/main/lib/ini.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Prototype pollution gaps: OG only blocked `__proto__`, missing `constructor` and `prototype`;
///    here all three are blocked on both section paths and keys via `.set()` + explicit guard.
/// 2. Cross-section duplicate-key leak (`bracketedArray: false`): OG used one global `duplicates`
///    map across the entire file, turning single keys in `[sectionB]` into arrays if `[sectionA]`
///    also used the same key name! Fixed by scoping duplicate tracking per section.

fn is_unsafe_key(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn unescape_ini(raw: str): str {
  s = raw.trim()
  if s.len >= 2 && ((s.starts("\"") && s.ends("\"")) || (s.starts("'") && s.ends("'"))) {
    inner = s.slice(1, s.len - 1)
    if s.starts("\"") {
      return inner.replace("\\\"", "\"").replace("\\n", "\n").replace("\\\\", "\\")
    }
    return inner
  }
  // Scan until unescaped `;` or `#`
  out = ""
  i = 0
  n = s.len
  for _step in 0..10000 {
    if i >= n { return out.trim() }
    ch = s.slice(i, i + 1)
    if ch == "\\" && i + 1 < n {
      nxt = s.slice(i + 1, i + 2)
      if nxt == ";" || nxt == "#" || nxt == "\\" {
        out = out + nxt
      } else {
        out = out + "\\" + nxt
      }
      i += 2
    } else if ch == ";" || ch == "#" {
      return out.trim()
    } else {
      out = out + ch
      i += 1
    }
  }
  return out.trim()
}

fn coerce_val(raw: str) {
  if raw == "true" { return true }
  if raw == "false" { return false }
  if raw == "null" { return null }
  return raw
}

fn set_nested(obj: record, parts: list, key: str, val): record {
  if is_unsafe_key(key) { return obj }
  return match parts {
    [] => obj.set(key, val)
    [head, ...tail] => {
      if is_unsafe_key(head) { return obj }
      existing = obj.has(head) ? obj[head] : {}
      updated = set_nested(existing, tail, key, val)
      obj.set(head, updated)
    }
  }
}

fn get_nested(obj: record, parts: list, key: str) {
  return match parts {
    [] => obj.has(key) ? obj[key] : null
    [head, ...tail] => obj.has(head) ? get_nested(obj[head], tail, key) : null
  }
}

fn has_nested(obj: record, parts: list, key: str): bool {
  return match parts {
    [] => obj.has(key)
    [head, ...tail] => obj.has(head) ? has_nested(obj[head], tail, key) : false
  }
}

fn decode_ini(src: str, bracketed_array: bool = true): record {
  out = {}
  section_parts = []
  // Fix OG bug: scope duplicate tracking PER section, not globally!
  section_dups = {}

  for raw_line in src.replace("\r\n", "\n").replace("\r", "\n").split("\n") {
    line = raw_line.trim()
    if line == "" || line.starts(";") || line.starts("#") {
      // skip comments & blank lines
    } else if line.starts("[") && line.ends("]") {
      sec = unescape_ini(line.slice(1, line.len - 1))
      section_parts = sec == "" ? [] : sec.split(".")
      section_dups = {}
    } else {
      eq = line.indexOf("=")
      key_raw = eq >= 0 ? unescape_ini(line.slice(0, eq)) : unescape_ini(line)
      val = eq >= 0 ? coerce_val(unescape_ini(line.slice(eq + 1))) : true

      is_arr = false
      key = key_raw
      if bracketed_array {
        if key_raw.len > 2 && key_raw.ends("[]") {
          is_arr = true
          key = key_raw.slice(0, key_raw.len - 2)
        }
      } else {
        prev_cnt = section_dups.has(key_raw) ? section_dups[key_raw] : 0
        section_dups = section_dups.set(key_raw, prev_cnt + 1)
        is_arr = prev_cnt >= 1
      }

      if !is_unsafe_key(key) {
        if is_arr {
          if !has_nested(out, section_parts, key) {
            out = set_nested(out, section_parts, key, [val])
          } else {
            cur = get_nested(out, section_parts, key)
            next_list = json.encode(cur).starts("[") ? [...cur, val] : [cur, val]
            out = set_nested(out, section_parts, key, next_list)
          }
        } else {
          out = set_nested(out, section_parts, key, val)
        }
      }
    }
  }
  return out
}

fn safe_ini(v): str {
  s = str(v)
  if s.has("=") || s.has("\n") || s.starts("[") || s != s.trim() {
    return json.encode(s)
  }
  return s.replace(";", "\\;").replace("#", "\\#")
}

fn encode_ini(obj: record, section: str = ""): str {
  lines = []
  children = []
  for ent in obj | entries {
    v = ent.value
    if v != null && json.encode(v).starts("[") {
      for item in v {
        lines = [...lines, safe_ini(ent.key + "[]") + "=" + safe_ini(item)]
      }
    } else if v != null && json.encode(v).starts("{") {
      children = [...children, ent]
    } else {
      lines = [...lines, safe_ini(ent.key) + "=" + safe_ini(v)]
    }
  }
  out = ""
  if section != "" && lines.len > 0 {
    out = "[" + section + "]\n" + lines.join("\n") + "\n"
  } else if lines.len > 0 {
    out = lines.join("\n") + "\n"
  }
  for child in children {
    sub_sec = section == "" ? child.key : section + "." + child.key
    sub_txt = encode_ini(child.value, sub_sec)
    if out != "" && sub_txt != "" { out = out + "\n" }
    out = out + sub_txt
  }
  return out
}

view decode(src: str, bracketed: bool = true): record = decode_ini(src, bracketed)
view encode(obj: record, section: str = ""): str = encode_ini(obj, section)

state ready {
  on parse(src: str) -> done(decode_ini(src, true))
  on stringify(obj: record) -> done(encode_ini(obj, ""))
}

final state done(result)
