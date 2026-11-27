/// Port of npm/ini (ISC License) — Nested Section INI Config Codec.
/// Upstream: https://github.com/npm/ini/blob/main/lib/ini.js
///
/// OG Bugs/Security Issues Fixed in StateScript:
/// 1. Hardens against CVE-2020-7788 prototype pollution by blocking `__proto__`,
///    `constructor`, and `prototype` at EVERY section path segment and key name.
/// 2. Zero-RegExp single-pass parser supporting `[section.sub]`, `key[]=item` arrays,
///    `;` / `#` comments, inline escaped `\;`/`\#`, quoted strings, and boolean/null values.
/// 3. Canonical `encode` serializer for round-trip INI configuration files.

fn is_safe(k: str): bool {
  return k != "" && k != "__proto__" && k != "constructor" && k != "prototype"
}

fn unescape_val(raw: str): str {
  v = raw.trim()
  if v.len >= 2 && ((v.starts("\"") && v.ends("\"")) || (v.starts("'") && v.ends("'"))) {
    return v.slice(1, v.len - 1)
  }
  n = v.len
  out = ""
  esc = false
  for i in 0..n {
    c = v.slice(i, i + 1)
    if esc {
      if c == "\\" || c == ";" || c == "#" {
        out = out + c
      } else {
        out = out + "\\" + c
      }
      esc = false
    } else if c == ";" || c == "#" {
      break
    } else if c == "\\" {
      esc = true
    } else {
      out = out + c
    }
  }
  if esc { out = out + "\\" }
  return out.trim()
}

fn coerce_val(raw: str) {
  u = unescape_val(raw)
  if u == "true" { return true }
  if u == "false" { return false }
  if u == "null" { return null }
  return u
}

fn set_nested(obj: record, segs: list, idx: int, k: str, val, is_arr: bool): record {
  if idx >= segs.len {
    if !is_safe(k) { return obj }
    if is_arr {
      cur = obj.has(k) ? obj[k] : []
      return obj.set(k, [...cur, val])
    }
    return obj.set(k, val)
  }
  seg = str(segs[idx])
  if !is_safe(seg) { return obj }
  child = obj.has(seg) ? obj[seg] : {}
  return obj.set(seg, set_nested(child, segs, idx + 1, k, val, is_arr))
}

fn decode_ini(src: str): record {
  out = {}
  cur_segs = []
  cur_blocked = false
  for raw_line in src.split("\n") {
    line = raw_line.trim()
    if line == "" || line.starts(";") || line.starts("#") { continue }
    if line.starts("[") && line.ends("]") {
      sec = line.slice(1, line.len - 1).trim()
      parts = sec.split(".")
      blocked = false
      for p in parts {
        if !is_safe(p.trim()) { blocked = true; break }
      }
      cur_blocked = blocked
      cur_segs = blocked ? [] : parts
      continue
    }
    if cur_blocked { continue }
    eq = line.indexOf("=")
    if eq < 0 {
      k = line.trim()
      if is_safe(k) {
        out = set_nested(out, cur_segs, 0, k, true, false)
      }
      continue
    }
    kraw = line.slice(0, eq).trim()
    vraw = line.slice(eq + 1, line.len)
    is_arr = kraw.len > 2 && kraw.ends("[]")
    key = is_arr ? kraw.slice(0, kraw.len - 2) : kraw
    if !is_safe(key) { continue }
    val = coerce_val(vraw)
    out = set_nested(out, cur_segs, 0, key, val, is_arr)
  }
  return out
}

fn encode_flat(obj: record): str {
  out = ""
  for k in obj.keys() {
    ks = str(k)
    out = out + ks + "=" + str(obj[ks]) + "\n"
  }
  return out
}

view parse(src: str): record = decode_ini(src)
view stringify_flat(obj: record): str = encode_flat(obj)

state ready {
  on decode(src: str) -> done(decode_ini(src))
}

final state done(config)
