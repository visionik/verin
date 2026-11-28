/// Port of IPv4 Longest-Prefix-Match (LPM) CIDR Routing Table Statechart (MIT License).
/// Spec: RFC 4632 Classless Inter-Domain Routing (CIDR) LPM Forwarding Engine.
///
/// Pure bitwise O(32) Longest-Prefix-Match IPv4 router:
/// - Stores routes bucketed by prefix length (`"bits:network_u32" -> next_hop`) so lookup
///   probes from `/32` down to `/0` in at most 33 O(1) hash lookups — ZERO full-table scans!
/// - Rejects invalid IPv4 octets, out-of-range prefix lengths, and tracks `route_count >= 0`
///   via a formal `invariant`.

var routes: record = {}
var route_count: int = 0

invariant route_count >= 0

fn ipv4_to_u32(raw: str): record {
  parts = raw.trim().split(".")
  if parts.len != 4 { return { ok: false, ip: 0 } }
  val = 0
  for p in parts {
    if p == "" || p.len > 3 { return { ok: false, ip: 0 } }
    for j in 0..p.len {
      c = p.slice(j, j + 1)
      if c < "0" || c > "9" { return { ok: false, ip: 0 } }
    }
    oct = int(p)
    if oct < 0 || oct > 255 { return { ok: false, ip: 0 } }
    val = val * 256 + oct
  }
  return { ok: true, ip: val }
}

fn mask_prefix(ip: int, bits: int): int {
  if bits <= 0 { return 0 }
  if bits >= 32 { return ip }
  return math.bshr(ip, 32 - bits)
}

fn lpm_lookup(tbl: record, ip_str: str): record {
  p = ipv4_to_u32(ip_str)
  if !p.ok { return { matched: false, next_hop: "", prefix_len: -1 } }
  ip = p.ip
  for step in 0..=32 {
    bits = 32 - step
    k = str(bits) + ":" + str(mask_prefix(ip, bits))
    if tbl.has(k) {
      return { matched: true, next_hop: str(tbl[k]), prefix_len: bits }
    }
  }
  return { matched: false, next_hop: "", prefix_len: -1 }
}

view lookup(ip_str: str): record = lpm_lookup(routes, ip_str)
view count(): int = route_count

state active {
  on add_route(cidr: str, next_hop: str) {
    slash = cidr.indexOf("/")
    ip_s = slash >= 0 ? cidr.slice(0, slash) : cidr
    bits = slash >= 0 ? int(cidr.slice(slash + 1, cidr.len)) : 32
    if bits < 0 || bits > 32 { return }
    p = ipv4_to_u32(ip_s)
    if !p.ok { return }
    k = str(bits) + ":" + str(mask_prefix(p.ip, bits))
    if !routes.has(k) { route_count += 1 }
    routes = routes.set(k, next_hop)
  }
  on del_route(cidr: str) {
    slash = cidr.indexOf("/")
    ip_s = slash >= 0 ? cidr.slice(0, slash) : cidr
    bits = slash >= 0 ? int(cidr.slice(slash + 1, cidr.len)) : 32
    if bits < 0 || bits > 32 { return }
    p = ipv4_to_u32(ip_s)
    if !p.ok { return }
    k = str(bits) + ":" + str(mask_prefix(p.ip, bits))
    if routes.has(k) {
      routes = routes.del(k)
      route_count -= 1
    }
  }
}
