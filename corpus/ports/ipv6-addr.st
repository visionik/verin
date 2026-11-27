/// Port of whitequark/ipaddr.js IPv6 (MIT License) — RFC 4291 / RFC 5952 IPv6 Codec & CIDR Matcher.
/// Upstream: https://github.com/whitequark/ipaddr.js/blob/main/lib/ipaddr.js
///
/// Zero-RegExp RFC 4291 / RFC 5952 IPv6 toolkit:
/// - `parse(addr)`: parses full or `::`-compressed IPv6 into 8 16-bit integer groups (rejecting double `::`, >8 groups, >4 hex digits)
/// - `expand(addr)`: formats canonical 39-char zero-padded full IPv6
/// - `compress(addr)`: applies RFC 5952 §4.2 longest-run `::` compression
/// - `cidr_contains(cidr, ip)`: exact 128-bit prefix containment over `/0../128`.

fn hex_u16(s: str): int {
  if s.len == 0 || s.len > 4 { return -1 }
  v = 0
  for i in 0..s.len {
    c = s.charCode(i)
    d = -1
    if c >= 48 && c <= 57 {
      d = c - 48
    } else if c >= 65 && c <= 70 {
      d = c - 55
    } else if c >= 97 && c <= 102 {
      d = c - 87
    }
    if d < 0 { return -1 }
    v = v * 16 + d
  }
  return v
}

fn parse_ipv6(raw: str): record {
  s = raw.trim()
  if s == "" { return { ok: false, groups: [] } }
  dd = s.indexOf("::")
  if dd >= 0 {
    // Reject more than one '::'
    if s.indexOf("::", dd + 2) >= 0 { return { ok: false, groups: [] } }
    left_s = s.slice(0, dd)
    right_s = s.slice(dd + 2)
    left_parts = left_s == "" ? [] : left_s.split(":")
    right_parts = right_s == "" ? [] : right_s.split(":")
    total = left_parts.len + right_parts.len
    if total >= 8 { return { ok: false, groups: [] } }
    groups = []
    for p in left_parts {
      v = hex_u16(str(p))
      if v < 0 { return { ok: false, groups: [] } }
      groups = [...groups, v]
    }
    zeros = 8 - total
    for _z in 0..zeros { groups = [...groups, 0] }
    for p in right_parts {
      v = hex_u16(str(p))
      if v < 0 { return { ok: false, groups: [] } }
      groups = [...groups, v]
    }
    return { ok: true, groups: groups }
  }
  parts = s.split(":")
  if parts.len != 8 { return { ok: false, groups: [] } }
  groups = []
  for p in parts {
    v = hex_u16(str(p))
    if v < 0 { return { ok: false, groups: [] } }
    groups = [...groups, v]
  }
  return { ok: true, groups: groups }
}

fn hex4(v: int, pad: bool): str {
  hx = "0123456789abcdef"
  d3 = math.band(math.bshr(v, 12), 15)
  d2 = math.band(math.bshr(v, 8), 15)
  d1 = math.band(math.bshr(v, 4), 15)
  d0 = math.band(v, 15)
  full = hx.slice(d3, d3 + 1) + hx.slice(d2, d2 + 1) + hx.slice(d1, d1 + 1) + hx.slice(d0, d0 + 1)
  if pad { return full }
  i = 0
  for _k in 0..3 {
    if full.slice(i, i + 1) != "0" { break }
    i += 1
  }
  return full.slice(i)
}

fn expand_ipv6(raw: str): str {
  p = parse_ipv6(raw)
  if !p.ok { return "" }
  parts = []
  for g in p.groups { parts = [...parts, hex4(int(g), true)] }
  return parts.join(":")
}

fn compress_ipv6(raw: str): str {
  p = parse_ipv6(raw)
  if !p.ok { return "" }
  gs = p.groups
  best_start = -1
  best_len = 1
  cur_start = -1
  cur_len = 0
  for i in 0..8 {
    if int(gs[i]) == 0 {
      if cur_start < 0 {
        cur_start = i
        cur_len = 1
      } else {
        cur_len += 1
      }
      if cur_len > best_len {
        best_len = cur_len
        best_start = cur_start
      }
    } else {
      cur_start = -1
      cur_len = 0
    }
  }
  if best_start < 0 {
    parts = []
    for g in gs { parts = [...parts, hex4(int(g), false)] }
    return parts.join(":")
  }
  left = []
  for i in 0..best_start { left = [...left, hex4(int(gs[i]), false)] }
  right = []
  for i in (best_start + best_len)..8 { right = [...right, hex4(int(gs[i]), false)] }
  return left.join(":") + "::" + right.join(":")
}

fn ipv6_cidr_contains(cidr: str, ip: str): bool {
  sl = cidr.indexOf("/")
  if sl <= 0 { return false }
  pref_s = cidr.slice(sl + 1).trim()
  if !pref_s.matches("^[0-9]+$") { return false }
  bits = int(pref_s)
  if bits < 0 || bits > 128 { return false }
  net = parse_ipv6(cidr.slice(0, sl))
  tgt = parse_ipv6(ip)
  if !net.ok || !tgt.ok { return false }
  rem = bits
  for i in 0..8 {
    if rem <= 0 { break }
    a = int(net.groups[i])
    b = int(tgt.groups[i])
    if rem >= 16 {
      if a != b { return false }
      rem -= 16
    } else {
      shift = 16 - rem
      if math.bshr(a, shift) != math.bshr(b, shift) { return false }
      rem = 0
    }
  }
  return true
}

view parse(addr: str): record = parse_ipv6(addr)
view expand(addr: str): str = expand_ipv6(addr)
view compress(addr: str): str = compress_ipv6(addr)
view cidr_contains(cidr: str, ip: str): bool = ipv6_cidr_contains(cidr, ip)

state ready {
  on normalize(addr: str) -> done(compress_ipv6(addr))
}

final state done(normalized)
