/// Port of RFC 8949 CBOR (Concise Binary Object Representation) Codec (MIT License).
/// Spec: https://datatracker.ietf.org/doc/html/rfc8949
///
/// Pure binary CBOR encoder & decoder over byte lists:
/// - Supports Major 0 (uint), Major 1 (negint), Major 3 (UTF-8 text), Major 4 (array),
///   Major 5 (map), and Major 7 (false/true/null) across 0..23, 1-byte, 2-byte, and 4-byte widths.
/// - Enforces `max_depth = 32` DoS guard and blocks prototype-polluting map keys.

fn is_safe_key(k: str): bool {
  return k != "__proto__" && k != "constructor" && k != "prototype"
}

fn read_arg(bs: list, pos: int, ai: int): record {
  n = bs.len
  if ai < 24 { return { ok: true, val: ai, next: pos } }
  if ai == 24 {
    if pos + 1 > n { return { ok: false, val: 0, next: pos } }
    return { ok: true, val: int(bs[pos]), next: pos + 1 }
  }
  if ai == 25 {
    if pos + 2 > n { return { ok: false, val: 0, next: pos } }
    return { ok: true, val: int(bs[pos]) * 256 + int(bs[pos + 1]), next: pos + 2 }
  }
  if ai == 26 {
    if pos + 4 > n { return { ok: false, val: 0, next: pos } }
    v = int(bs[pos]) * 16777216 + int(bs[pos + 1]) * 65536 + int(bs[pos + 2]) * 256 + int(bs[pos + 3])
    return { ok: true, val: v, next: pos + 4 }
  }
  return { ok: false, val: 0, next: pos }
}

fn ascii_from_bytes(bs: list, start: int, slen: int): str {
  chars = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~"
  out = ""
  for i in 0..slen {
    b = int(bs[start + i])
    if b >= 32 && b <= 126 {
      out = out + chars.slice(b - 32, b - 31)
    } else if b == 10 {
      out = out + "\n"
    } else if b == 9 {
      out = out + "\t"
    }
  }
  return out
}

fn decode_cbor_at(bs: list, pos: int, depth: int): record {
  if depth > 32 || pos >= bs.len { return { ok: false, val: null, next: pos } }
  ib = int(bs[pos])
  major = math.bshr(ib, 5)
  ai = math.band(ib, 31)
  if major == 7 {
    if ai == 20 { return { ok: true, val: false, next: pos + 1 } }
    if ai == 21 { return { ok: true, val: true, next: pos + 1 } }
    if ai == 22 { return { ok: true, val: null, next: pos + 1 } }
    return { ok: false, val: null, next: pos }
  }
  arg = read_arg(bs, pos + 1, ai)
  if !arg.ok { return { ok: false, val: null, next: pos } }
  if major == 0 { return { ok: true, val: arg.val, next: arg.next } }
  if major == 1 { return { ok: true, val: -1 - arg.val, next: arg.next } }
  if major == 3 {
    if arg.next + arg.val > bs.len { return { ok: false, val: null, next: pos } }
    return { ok: true, val: ascii_from_bytes(bs, arg.next, arg.val), next: arg.next + arg.val }
  }
  if major == 4 {
    cur = arg.next
    items = []
    for _i in 0..arg.val {
      el = decode_cbor_at(bs, cur, depth + 1)
      if !el.ok { return el }
      items = [...items, el.val]
      cur = el.next
    }
    return { ok: true, val: items, next: cur }
  }
  if major == 5 {
    cur = arg.next
    rec = {}
    for _i in 0..arg.val {
      kr = decode_cbor_at(bs, cur, depth + 1)
      if !kr.ok { return kr }
      vr = decode_cbor_at(bs, kr.next, depth + 1)
      if !vr.ok { return vr }
      ks = str(kr.val)
      if is_safe_key(ks) { rec = rec.set(ks, vr.val) }
      cur = vr.next
    }
    return { ok: true, val: rec, next: cur }
  }
  return { ok: false, val: null, next: pos }
}

fn push_head(out: list, major: int, val: int): list {
  hi = math.bshl(major, 5)
  if val < 24 { return [...out, hi + val] }
  if val < 256 { return [...out, hi + 24, val] }
  if val < 65536 { return [...out, hi + 25, math.bshr(val, 8), math.band(val, 255)] }
  return [
    ...out,
    hi + 26,
    math.band(math.bshr(val, 24), 255),
    math.band(math.bshr(val, 16), 255),
    math.band(math.bshr(val, 8), 255),
    math.band(val, 255),
  ]
}

fn encode_cbor_into(v, out: list, depth: int): list {
  if depth > 32 || v == null { return [...out, 246] }
  t = type_of(v)
  if t == "bool" { return [...out, v == true ? 245 : 244] }
  if t == "number" {
    iv = int(v)
    if iv >= 0 { return push_head(out, 0, iv) }
    return push_head(out, 1, -1 - iv)
  }
  if t == "string" {
    s = str(v)
    res = push_head(out, 3, s.len)
    for i in 0..s.len { res = [...res, s.charCode(i)] }
    return res
  }
  if t == "list" {
    res = push_head(out, 4, v.len)
    for el in v { res = encode_cbor_into(el, res, depth + 1) }
    return res
  }
  if t == "record" {
    ks = v.keys()
    res = push_head(out, 5, ks.len)
    for k in ks {
      ks_str = str(k)
      res = encode_cbor_into(ks_str, res, depth + 1)
      res = encode_cbor_into(v[ks_str], res, depth + 1)
    }
    return res
  }
  return [...out, 246]
}

view encode(v): list = encode_cbor_into(v, [], 0)
view decode(bs: list): record = decode_cbor_at(bs, 0, 0)

state ready {
  on decode_bytes(bs: list) -> done(decode_cbor_at(bs, 0, 0))
}

final state done(result)
