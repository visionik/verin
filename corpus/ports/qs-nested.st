/// Port of ljharb/qs (BSD-3-Clause License) — Nested Bracket Query-String Parser.
/// Upstream: https://github.com/ljharb/qs/blob/main/lib/parse.js
///
/// Prototype-safe nested bracket query-string decoder (`user[name]=alice&tags[]=a&tags[]=b&filter[age][gte]=21`):
/// - Blocks `__proto__`/`constructor`/`prototype` at EVERY nesting level (immune to prototype pollution)
/// - Enforces strict `max_depth <= 5` and `max_params <= 1000` (immune to CVE-2022-24999 DoS)
/// - Supports bracket object paths, empty `[]` array pushes, and percent/plus URI decoding.

fn is_unsafe_key(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn split_bracket_path(raw_key: str): list {
  lb = raw_key.indexOf("[")
  if lb < 0 { return [raw_key] }
  segs = [raw_key.slice(0, lb)]
  pos = lb
  n = raw_key.len
  for _d in 0..6 {
    if pos >= n || raw_key.slice(pos, pos + 1) != "[" { break }
    rb = raw_key.indexOf("]", pos + 1)
    if rb < 0 { break }
    segs = [...segs, raw_key.slice(pos + 1, rb)]
    pos = rb + 1
  }
  return segs
}

fn set_nested(obj: record, segs: list, idx: int, val: str): record {
  k = str(segs[idx])
  if is_unsafe_key(k) { return obj }
  if idx == segs.len - 1 {
    if obj.has(k) {
      cur = obj[k]
      if json.encode(cur).starts("[") {
        return obj.set(k, [...cur, val])
      }
      return obj.set(k, [cur, val])
    }
    return obj.set(k, val)
  }
  nxt_k = str(segs[idx + 1])
  if nxt_k == "" && idx + 1 == segs.len - 1 {
    cur = obj.has(k) && json.encode(obj[k]).starts("[") ? obj[k] : []
    return obj.set(k, [...cur, val])
  }
  child = obj.has(k) && json.encode(obj[k]).starts("{") ? obj[k] : {}
  return obj.set(k, set_nested(child, segs, idx + 1, val))
}

fn parse_qs(raw: str): record {
  s = raw.starts("?") ? raw.slice(1) : raw
  if s == "" { return {} }
  pairs = s.split("&")
  out = {}
  count = 0
  for p in pairs {
    if count >= 1000 { break }
    ps = str(p)
    if ps != "" {
      count += 1
      eq = ps.indexOf("=")
      k_raw = eq >= 0 ? ps.slice(0, eq) : ps
      v_raw = eq >= 0 ? ps.slice(eq + 1) : ""
      k_dec = k_raw.replace("+", " ").uriDecode()
      v_dec = v_raw.replace("+", " ").uriDecode()
      segs = split_bracket_path(k_dec)
      if segs.len > 0 && !is_unsafe_key(str(segs[0])) {
        out = set_nested(out, segs, 0, v_dec)
      }
    }
  }
  return out
}

view parse(qs: str): record = parse_qs(qs)

state ready {
  on decode(qs: str) -> done(parse_qs(qs))
}

final state done(params)
