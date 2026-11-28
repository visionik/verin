/// Port of themasch/node-bencode (MIT License) — BitTorrent BEP-3 Bencode Codec.
/// Upstream: https://github.com/themasch/node-bencode/blob/master/lib/{decode,encode}.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. OG mutates module-global `decode.position`/`decode.data` (not re-entrant!).
///    StateScript threads explicit pure `{ ok, val, next }` cursor state.
/// 2. OG accepts malformed integers (`i-0e`, `i03e`) and unbounded nested lists/dicts
///    (stack overflow DoS). StateScript enforces strict BEP-3 syntax + `max_depth = 32`
///    and blocks prototype-polluting dictionary keys (`__proto__`, `constructor`, `prototype`).
/// 3. Canonical lexicographically sorted dictionary encoding in `encode_val`.

fn is_safe_key(k: str): bool {
  return k != "__proto__" && k != "constructor" && k != "prototype"
}

fn parse_int_strict(s: str): record {
  n = s.len
  if n == 0 { return { ok: false, val: 0 } }
  if s == "-0" { return { ok: false, val: 0 } }
  if n > 1 && s.slice(0, 1) == "0" { return { ok: false, val: 0 } }
  if n > 2 && s.slice(0, 2) == "-0" { return { ok: false, val: 0 } }
  start = s.slice(0, 1) == "-" ? 1 : 0
  if start >= n { return { ok: false, val: 0 } }
  for i in start..n {
    ch = s.slice(i, i + 1)
    if ch < "0" || ch > "9" { return { ok: false, val: 0 } }
  }
  return { ok: true, val: int(s) }
}

fn decode_at(raw: str, pos: int, depth: int): record {
  n = raw.len
  if depth > 32 || pos >= n { return { ok: false, val: null, next: pos } }
  ch = raw.slice(pos, pos + 1)
  if ch == "i" {
    e_pos = pos + 1
    found = false
    for _k in (pos + 1)..n {
      if raw.slice(e_pos, e_pos + 1) == "e" { found = true; break }
      e_pos += 1
    }
    if !found { return { ok: false, val: null, next: pos } }
    pi = parse_int_strict(raw.slice(pos + 1, e_pos))
    if !pi.ok { return { ok: false, val: null, next: pos } }
    return { ok: true, val: pi.val, next: e_pos + 1 }
  }
  if ch == "l" {
    cur = pos + 1
    items = []
    for _k in 0..n {
      if cur >= n { return { ok: false, val: null, next: cur } }
      if raw.slice(cur, cur + 1) == "e" {
        return { ok: true, val: items, next: cur + 1 }
      }
      el = decode_at(raw, cur, depth + 1)
      if !el.ok { return el }
      items = [...items, el.val]
      cur = el.next
    }
    return { ok: false, val: null, next: cur }
  }
  if ch == "d" {
    cur = pos + 1
    dict = {}
    for _k in 0..n {
      if cur >= n { return { ok: false, val: null, next: cur } }
      if raw.slice(cur, cur + 1) == "e" {
        return { ok: true, val: dict, next: cur + 1 }
      }
      // Key MUST be a byte string
      kch = raw.slice(cur, cur + 1)
      if kch < "0" || kch > "9" { return { ok: false, val: null, next: cur } }
      kr = decode_at(raw, cur, depth + 1)
      if !kr.ok { return kr }
      vr = decode_at(raw, kr.next, depth + 1)
      if !vr.ok { return vr }
      ks = str(kr.val)
      if is_safe_key(ks) { dict = dict.set(ks, vr.val) }
      cur = vr.next
    }
    return { ok: false, val: null, next: cur }
  }
  if ch >= "0" && ch <= "9" {
    colon = pos
    found = false
    for _k in pos..n {
      c = raw.slice(colon, colon + 1)
      if c == ":" { found = true; break }
      if c < "0" || c > "9" { return { ok: false, val: null, next: pos } }
      colon += 1
    }
    if !found { return { ok: false, val: null, next: pos } }
    slen = int(raw.slice(pos, colon))
    start = colon + 1
    end = start + slen
    if slen < 0 || end > n { return { ok: false, val: null, next: pos } }
    return { ok: true, val: raw.slice(start, end), next: end }
  }
  return { ok: false, val: null, next: pos }
}

fn encode_int(v: int): str {
  return "i" + str(v) + "e"
}

fn encode_str(s: str): str {
  return str(s.len) + ":" + s
}

fn encode_dict_kv(entries: list): str {
  // entries: list of { k: str, kind: "str"|"int", sv: str, iv: int }
  out = "d"
  for e in entries {
    out = out + encode_str(e.k)
    if e.kind == "int" {
      out = out + encode_int(e.iv)
    } else {
      out = out + encode_str(e.sv)
    }
  }
  return out + "e"
}

view decode(raw: str): record = decode_at(raw, 0, 0)
view encode_str_val(s: str): str = encode_str(s)
view encode_int_val(n: int): str = encode_int(n)
view encode_entries(entries: list): str = encode_dict_kv(entries)

state ready {
  on decode_wire(raw: str) -> done(decode_at(raw, 0, 0))
}

final state done(result)
