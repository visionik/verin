/// Port of MessagePack Binary Serialization Wire Format (MIT License).
/// Spec: https://github.com/msgpack/msgpack/blob/master/spec.md
///
/// Pure binary MessagePack encoder & decoder over byte lists:
/// - Supports positive/negative fixint, uint8/16/32, int16/32, nil, bool, fixstr/str8/str16,
///   fixarray/array16, and fixmap/map16 using O(1) `type_of()` dispatch!
/// - Enforces `max_depth = 32` DoS guard and blocks prototype-polluting map keys.

fn is_safe_key(k: str): bool {
  return k != "__proto__" && k != "constructor" && k != "prototype"
}

fn ascii_from_bytes(bs: list, start: int, slen: int): str {
  chars = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~"
  out = ""
  for i in 0..slen {
    b = int(bs[start + i])
    if b >= 32 && b <= 126 {
      out = out + chars.slice(b - 32, b - 31)
    }
  }
  return out
}

fn decode_mp_at(bs: list, pos: int, depth: int): record {
  n = bs.len
  if depth > 32 || pos >= n { return { ok: false, val: null, next: pos } }
  b = int(bs[pos])
  if b <= 127 { return { ok: true, val: b, next: pos + 1 } }
  if b >= 224 { return { ok: true, val: b - 256, next: pos + 1 } }
  if b == 192 { return { ok: true, val: null, next: pos + 1 } }
  if b == 194 { return { ok: true, val: false, next: pos + 1 } }
  if b == 195 { return { ok: true, val: true, next: pos + 1 } }
  if b == 204 {
    if pos + 2 > n { return { ok: false, val: null, next: pos } }
    return { ok: true, val: int(bs[pos + 1]), next: pos + 2 }
  }
  if b == 205 {
    if pos + 3 > n { return { ok: false, val: null, next: pos } }
    return { ok: true, val: int(bs[pos + 1]) * 256 + int(bs[pos + 2]), next: pos + 3 }
  }
  if b == 206 {
    if pos + 5 > n { return { ok: false, val: null, next: pos } }
    v = int(bs[pos + 1]) * 16777216 + int(bs[pos + 2]) * 65536 + int(bs[pos + 3]) * 256 + int(bs[pos + 4])
    return { ok: true, val: v, next: pos + 5 }
  }
  if b >= 160 && b <= 191 {
    slen = b - 160
    if pos + 1 + slen > n { return { ok: false, val: null, next: pos } }
    return { ok: true, val: ascii_from_bytes(bs, pos + 1, slen), next: pos + 1 + slen }
  }
  if b == 217 {
    if pos + 2 > n { return { ok: false, val: null, next: pos } }
    slen = int(bs[pos + 1])
    if pos + 2 + slen > n { return { ok: false, val: null, next: pos } }
    return { ok: true, val: ascii_from_bytes(bs, pos + 2, slen), next: pos + 2 + slen }
  }
  if (b >= 144 && b <= 159) || b == 220 {
    alen = b == 220 ? int(bs[pos + 1]) * 256 + int(bs[pos + 2]) : b - 144
    cur = b == 220 ? pos + 3 : pos + 1
    items = []
    for _i in 0..alen {
      el = decode_mp_at(bs, cur, depth + 1)
      if !el.ok { return el }
      items = [...items, el.val]
      cur = el.next
    }
    return { ok: true, val: items, next: cur }
  }
  if (b >= 128 && b <= 143) || b == 222 {
    mlen = b == 222 ? int(bs[pos + 1]) * 256 + int(bs[pos + 2]) : b - 128
    cur = b == 222 ? pos + 3 : pos + 1
    rec = {}
    for _i in 0..mlen {
      kr = decode_mp_at(bs, cur, depth + 1)
      if !kr.ok { return kr }
      vr = decode_mp_at(bs, kr.next, depth + 1)
      if !vr.ok { return vr }
      ks = str(kr.val)
      if is_safe_key(ks) { rec = rec.set(ks, vr.val) }
      cur = vr.next
    }
    return { ok: true, val: rec, next: cur }
  }
  return { ok: false, val: null, next: pos }
}

fn encode_mp_into(v, out: list, depth: int): list {
  if depth > 32 || v == null { return [...out, 192] }
  t = type_of(v)
  if t == "bool" { return [...out, v == true ? 195 : 194] }
  if t == "number" {
    iv = int(v)
    if iv >= 0 && iv <= 127 { return [...out, iv] }
    if iv >= -32 && iv < 0 { return [...out, 256 + iv] }
    if iv >= 0 && iv < 256 { return [...out, 204, iv] }
    if iv >= 0 && iv < 65536 { return [...out, 205, math.bshr(iv, 8), math.band(iv, 255)] }
    return [...out, 206, math.band(math.bshr(iv, 24), 255), math.band(math.bshr(iv, 16), 255), math.band(math.bshr(iv, 8), 255), math.band(iv, 255)]
  }
  if t == "string" {
    s = str(v)
    res = s.len < 32 ? [...out, 160 + s.len] : [...out, 217, s.len]
    for i in 0..s.len { res = [...res, s.charCode(i)] }
    return res
  }
  if t == "list" {
    res = v.len < 16 ? [...out, 144 + v.len] : [...out, 220, math.bshr(v.len, 8), math.band(v.len, 255)]
    for el in v { res = encode_mp_into(el, res, depth + 1) }
    return res
  }
  if t == "record" {
    ks = v.keys()
    res = ks.len < 16 ? [...out, 128 + ks.len] : [...out, 222, math.bshr(ks.len, 8), math.band(ks.len, 255)]
    for k in ks {
      ks_str = str(k)
      res = encode_mp_into(ks_str, res, depth + 1)
      res = encode_mp_into(v[ks_str], res, depth + 1)
    }
    return res
  }
  return [...out, 192]
}

view encode(v): list = encode_mp_into(v, [], 0)
view decode(bs: list): record = decode_mp_at(bs, 0, 0)

state ready {
  on decode_bytes(bs: list) -> done(decode_mp_at(bs, 0, 0))
}

final state done(result)
